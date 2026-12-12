// SPDX-License-Identifier: MPL-2.0

use gst::{glib, prelude::*, subclass::prelude::*};
use gst_rtp::RTPBuffer;
use std::{
    collections::VecDeque,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

use super::wire::{
    BURST_PROTECTION_PERCENT, Decoder, Encoder, MAX_PROTECTION_PERCENT, MIN_REPAIR_BITRATE, MediaPacket, PacketId,
    REPAIR_PT, VIDEO_PT,
};

const BASE_PROTECTION_PERCENT: u32 = 7;
const SUSTAINED_PROTECTION_PERCENT: u32 = 60;
const FEEDBACK_AGE: Duration = Duration::from_millis(900);
const MAX_FEEDBACK_REPORTS: usize = 32;
// Sender.attach_track negotiates TWCC with this id. The RTP session fills the sequence.
const TWCC_EXTENSION: [u8; 8] = [0xbe, 0xde, 0, 1, 0x31, 0, 0, 0];

#[derive(Default)]
struct Feedback {
    reports: VecDeque<(Instant, usize, usize)>,
    sustained: u32,
}

impl Feedback {
    fn observe(&mut self, now: Instant, total: usize, lost: usize) -> Option<u32> {
        if total == 0 {
            return None;
        }
        while self.reports.front().is_some_and(|(at, _, _)| {
            now.duration_since(*at) > FEEDBACK_AGE || self.reports.len() == MAX_FEEDBACK_REPORTS
        }) {
            self.reports.pop_front();
        }
        if self.reports.is_empty() {
            self.sustained = 0;
        }
        self.reports.push_back((now, total, lost));
        let burst = total >= 32 && lost * 100 >= total * 14;
        let (total, lost) = self.reports.iter().fold((0, 0), |(t, l), (_, n, m)| (t + n, l + m));
        if total < 24 {
            return None;
        }
        // Additional parity costs encoder bandwidth. Require repeated evidence
        // and use different entry/exit thresholds to avoid cycling NVENC.
        if self.reports.len() >= 2 && total >= 96 {
            let high = if self.sustained == MAX_PROTECTION_PERCENT { 21 } else { 26 };
            let moderate = if self.sustained >= SUSTAINED_PROTECTION_PERCENT { 12 } else { 17 };
            self.sustained = if lost * 100 >= total * high {
                MAX_PROTECTION_PERCENT
            } else if lost * 100 >= total * moderate {
                SUSTAINED_PROTECTION_PERCENT
            } else {
                0
            };
        }
        if self.sustained != 0 {
            return Some(self.sustained);
        }
        if burst {
            return Some(BURST_PROTECTION_PERCENT);
        }
        // Reserve parity in proportion to measured primary-packet loss. Both the
        // protected media and its parity are charged to the existing RTP pacer.
        Some((BASE_PROTECTION_PERCENT + (200 * lost / total) as u32).min(BURST_PROTECTION_PERCENT))
    }
}

struct State {
    enabled: bool,
    decode: bool,
    burst_reserved: bool,
    percent: u32,
    paced_bitrate: u32,
    repair_fits: bool,
    feedback: Feedback,
    encoder: Encoder,
    decoder: Decoder,
    fec_packets: u64,
    rtx_repair_packets: u64,
    recovered_packets: u64,
    prefer_fec_grace: bool,
}

impl Default for State {
    fn default() -> Self {
        Self {
            enabled: false,
            decode: false,
            burst_reserved: false,
            percent: BASE_PROTECTION_PERCENT,
            paced_bitrate: 2_500_000,
            repair_fits: true,
            feedback: Feedback::default(),
            encoder: Encoder::default(),
            decoder: Decoder::default(),
            fec_packets: 0,
            rtx_repair_packets: 0,
            recovered_packets: 0,
            prefer_fec_grace: false,
        }
    }
}

impl State {
    fn effective_percent(&self) -> u32 {
        if !self.repair_fits {
            0
        } else if self.burst_reserved && self.percent > BASE_PROTECTION_PERCENT {
            // The encoder already left this space in the paced budget. Use it
            // to repair isolated losses locally instead of waiting for an RTT.
            self.percent.max(BURST_PROTECTION_PERCENT)
        } else {
            self.percent
        }
    }

    fn set_paced_bitrate(&mut self, bps: u32) {
        self.paced_bitrate = bps;
        if self.repair_fits && bps < MIN_REPAIR_BITRATE {
            self.repair_fits = false;
            self.encoder.clear_block();
        } else if !self.repair_fits && bps >= MIN_REPAIR_BITRATE + 150_000 {
            self.repair_fits = true;
        }
    }
}

pub struct RtpRsFec {
    sinkpad: gst::Pad,
    srcpad: gst::Pad,
    state: Mutex<State>,
}

fn make_rtp(id: PacketId, pt: u8, marker: bool, payload: &[u8], timing: &gst::BufferRef) -> gst::Buffer {
    let mut data = Vec::with_capacity(12 + TWCC_EXTENSION.len() + payload.len());
    let repair = pt == REPAIR_PT;
    data.push(if repair { 0x90 } else { 0x80 });
    data.push(pt | (u8::from(marker) << 7));
    data.extend_from_slice(&id.sequence.to_be_bytes());
    data.extend_from_slice(&id.timestamp.to_be_bytes());
    data.extend_from_slice(&id.ssrc.to_be_bytes());
    if repair {
        data.extend_from_slice(&TWCC_EXTENSION);
    }
    data.extend_from_slice(payload);
    let mut buffer = gst::Buffer::from_mut_slice(data);
    let output = buffer.get_mut().unwrap();
    output.set_pts(timing.pts());
    output.set_dts(timing.dts());
    buffer
}

impl RtpRsFec {
    fn chain(&self, buffer: gst::Buffer) -> Result<gst::FlowSuccess, gst::FlowError> {
        let mut state = self.state.lock().unwrap();
        if !state.enabled || (!state.decode && !state.repair_fits) {
            drop(state);
            return self.srcpad.push(buffer);
        }
        let Ok(packet) = RTPBuffer::from_buffer_readable(&buffer) else {
            drop(state);
            return self.srcpad.push(buffer);
        };
        let pt = packet.payload_type();
        let parity = state.decode && pt == REPAIR_PT;
        let retransmission = !state.decode && pt != VIDEO_PT && pt != REPAIR_PT && unsafe {
            // rtprtxsend marks retransmissions before they enter the AUX sender.
            gst::ffi::gst_buffer_has_flags(
                buffer.as_ptr().cast_mut(), gst_rtp::RTPBufferFlags::RETRANSMISSION.bits(),
            ) != 0
        };
        if pt != VIDEO_PT && !parity && !retransmission {
            drop(packet);
            drop(state);
            return self.srcpad.push(buffer);
        }
        let Ok(payload) = packet.payload() else {
            drop(packet);
            drop(state);
            return if parity { Ok(gst::FlowSuccess::Ok) } else { self.srcpad.push(buffer) };
        };
        let id = PacketId {
            ssrc: packet.ssrc(), timestamp: packet.timestamp(), sequence: packet.seq(),
        };
        let media = MediaPacket { id, marker: packet.is_marker(), payload };
        let previous_grace = state.prefer_fec_grace;
        let additional: Vec<_> = if state.decode {
            let now = Instant::now();
            let recovered = if parity {
                state.fec_packets += 1;
                state.decoder.parity(now, id, payload)
            } else {
                state.decoder.media(now, &media)
            };
            state.recovered_packets += recovered.len() as u64;
            state.prefer_fec_grace = state.decoder.prefer_fec_grace(now);
            recovered.into_iter()
                .map(|p| make_rtp(p.id, VIDEO_PT, p.marker, &p.payload, &buffer))
                .collect()
        } else {
            let percent = state.effective_percent();
            let burst = state.percent >= BURST_PROTECTION_PERCENT;
            let pace = state.paced_bitrate;
            let now = Instant::now();
            let repairs = if retransmission {
                let repair = state.encoder.retransmission(now, id.timestamp, payload, pace);
                state.rtx_repair_packets += u64::from(repair.is_some());
                repair.into_iter().collect()
            } else {
                state.encoder.media(now, &media, percent, pace, burst)
            };
            state.fec_packets += repairs.len() as u64;
            repairs.into_iter()
                .map(|p| make_rtp(p.id, REPAIR_PT, false, &p.bytes, &buffer))
                .collect()
        };
        let grace_changed = previous_grace != state.prefer_fec_grace;
        drop(packet);
        drop(state);
        if grace_changed {
            self.obj().notify("prefer-fec-grace");
        }
        if !parity {
            self.srcpad.push(buffer)?;
        }
        for packet in additional {
            self.srcpad.push(packet)?;
        }
        Ok(gst::FlowSuccess::Ok)
    }

    fn feedback(&self, event: &gst::Event) {
        let Some(report) = event.structure().filter(|field| field.name() == "RTPTWCCPackets") else {
            return;
        };
        {
            let state = self.state.lock().unwrap();
            if !state.enabled || state.decode {
                return;
            }
        }
        let Ok(packets) = report.get::<glib::ValueArray>("packets") else {
            return;
        };
        let (total, lost) = packets.iter().filter_map(|item| {
            let status = item.get::<gst::Structure>().ok()?;
            if status.get::<u8>("payload-type").ok()? != VIDEO_PT {
                return None;
            }
            status.get::<bool>("lost").ok()
        }).fold((0, 0), |(t, l), missing| (t + 1, l + usize::from(missing)));
        let mut state = self.state.lock().unwrap();
        let previous = state.effective_percent();
        if let Some(percent) = state.feedback.observe(Instant::now(), total, lost) {
            state.percent = percent;
        }
        if previous != state.effective_percent() {
            drop(state);
            self.obj().notify("protection-percent");
        }
    }
}

#[glib::object_subclass]
impl ObjectSubclass for RtpRsFec {
    const NAME: &'static str = "GstBabaganRtpRsFec";
    type Type = super::RtpRsFec;
    type ParentType = gst::Element;

    fn with_class(klass: &Self::Class) -> Self {
        let flags = gst::PadFlags::PROXY_CAPS | gst::PadFlags::PROXY_ALLOCATION;
        let sinkpad = gst::Pad::builder_from_template(&klass.pad_template("sink").unwrap())
            .chain_function(|_, parent, buffer| Self::catch_panic_pad_function(
                parent, || Err(gst::FlowError::Error), |this| this.chain(buffer),
            ))
            .event_function(|pad, parent, event| Self::catch_panic_pad_function(parent, || false, |this| {
                if event.type_() == gst::EventType::FlushStop {
                    let mut state = this.state.lock().unwrap();
                    state.encoder.clear_block();
                    state.decoder = Decoder::default();
                }
                gst::Pad::event_default(pad, parent, event)
            }))
            .flags(flags)
            .build();
        let srcpad = gst::Pad::builder_from_template(&klass.pad_template("src").unwrap())
            .event_function(|pad, parent, event| Self::catch_panic_pad_function(parent, || false, |this| {
                this.feedback(&event);
                gst::Pad::event_default(pad, parent, event)
            }))
            .flags(flags)
            .build();
        Self { sinkpad, srcpad, state: Mutex::new(State::default()) }
    }
}

impl ObjectImpl for RtpRsFec {
    fn constructed(&self) {
        self.parent_constructed();
        self.obj().add_pad(&self.sinkpad).unwrap();
        self.obj().add_pad(&self.srcpad).unwrap();
    }

    fn properties() -> &'static [glib::ParamSpec] {
        static PROPERTIES: LazyLock<Vec<glib::ParamSpec>> = LazyLock::new(|| vec![
            glib::ParamSpecBoolean::builder("decode").mutable_ready().build(),
            glib::ParamSpecBoolean::builder("enabled").mutable_playing().build(),
            glib::ParamSpecBoolean::builder("burst-reserved").mutable_playing().build(),
            glib::ParamSpecUInt::builder("paced-bitrate").minimum(1).default_value(2_500_000)
                .mutable_playing().build(),
            glib::ParamSpecUInt::builder("protection-percent").maximum(MAX_PROTECTION_PERCENT)
                .default_value(BASE_PROTECTION_PERCENT).read_only().build(),
            glib::ParamSpecUInt64::builder("fec-packets").read_only().build(),
            glib::ParamSpecUInt64::builder("rtx-repair-packets").read_only().build(),
            glib::ParamSpecUInt64::builder("recovered-packets").read_only().build(),
            glib::ParamSpecBoolean::builder("prefer-fec-grace").read_only().build(),
        ]);
        PROPERTIES.as_ref()
    }

    fn set_property(&self, _id: usize, value: &glib::Value, spec: &glib::ParamSpec) {
        let mut state = self.state.lock().unwrap();
        let previous = state.effective_percent();
        match spec.name() {
            "decode" => state.decode = value.get().unwrap(),
            "enabled" => state.enabled = value.get().unwrap(),
            "burst-reserved" => state.burst_reserved = value.get().unwrap(),
            "paced-bitrate" => state.set_paced_bitrate(value.get().unwrap()),
            _ => unreachable!(),
        }
        if previous != state.effective_percent() {
            drop(state);
            self.obj().notify("protection-percent");
        }
    }

    fn property(&self, _id: usize, spec: &glib::ParamSpec) -> glib::Value {
        let state = self.state.lock().unwrap();
        match spec.name() {
            "decode" => state.decode.to_value(),
            "enabled" => state.enabled.to_value(),
            "burst-reserved" => state.burst_reserved.to_value(),
            "paced-bitrate" => state.paced_bitrate.to_value(),
            "protection-percent" => state.effective_percent().to_value(),
            "fec-packets" => state.fec_packets.to_value(),
            "rtx-repair-packets" => state.rtx_repair_packets.to_value(),
            "recovered-packets" => state.recovered_packets.to_value(),
            "prefer-fec-grace" => state.prefer_fec_grace.to_value(),
            _ => unreachable!(),
        }
    }
}

impl GstObjectImpl for RtpRsFec {}

impl ElementImpl for RtpRsFec {
    fn metadata() -> Option<&'static gst::subclass::ElementMetadata> {
        static META: LazyLock<gst::subclass::ElementMetadata> = LazyLock::new(|| {
            gst::subclass::ElementMetadata::new(
                "Babagan RTP Reed–Solomon protection", "Filter/Network/RTP",
                "Protects native screen video with separate paced RTP repair packets", "Babagan",
            )
        });
        Some(&*META)
    }

    fn pad_templates() -> &'static [gst::PadTemplate] {
        static TEMPLATES: LazyLock<Vec<gst::PadTemplate>> = LazyLock::new(|| {
            let caps = gst::Caps::builder("application/x-rtp").build();
            vec![
                gst::PadTemplate::new("sink", gst::PadDirection::Sink, gst::PadPresence::Always, &caps).unwrap(),
                gst::PadTemplate::new("src", gst::PadDirection::Src, gst::PadPresence::Always, &caps).unwrap(),
            ]
        });
        TEMPLATES.as_ref()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repairs_twenty_percent_within_the_wire_budget() {
        let now = Instant::now();
        let mut history = Feedback::default();
        assert_eq!(history.observe(now, 150, 0), Some(BASE_PROTECTION_PERCENT));
        let spike = now + Duration::from_millis(250);
        assert_eq!(history.observe(spike, 100, 20), Some(35));
        assert_eq!(history.observe(spike + FEEDBACK_AGE * 2, 100, 0), Some(BASE_PROTECTION_PERCENT));
    }

    #[test]
    fn sustained_loss_increases_parity_without_chasing_every_report() {
        let mut history = Feedback::default();
        let now = Instant::now();
        let mut observe = |tick: u64, lost| history.observe(now + Duration::from_millis(tick * 250), 200, lost);
        assert_eq!(observe(0, 40), Some(35));
        let moderate = observe(1, 40).unwrap();
        assert!(moderate > 35);
        observe(2, 60);
        observe(3, 60);
        let high = observe(4, 60).unwrap();
        assert!(high > moderate);
        assert_eq!(observe(5, 38), Some(high));
        assert_eq!(observe(10, 0), Some(BASE_PROTECTION_PERCENT));
    }

    #[test]
    fn only_spend_the_preallocated_burst_budget_when_packets_are_missing() {
        let mut state = State::default();
        state.percent = 9;
        assert_eq!(state.effective_percent(), 9);
        state.burst_reserved = true;
        assert_eq!(state.effective_percent(), BURST_PROTECTION_PERCENT);
        state.percent = BASE_PROTECTION_PERCENT;
        assert_eq!(state.effective_percent(), BASE_PROTECTION_PERCENT);
        state.percent = SUSTAINED_PROTECTION_PERCENT;
        assert_eq!(state.effective_percent(), SUSTAINED_PROTECTION_PERCENT);
    }

    #[test]
    fn the_encoder_keeps_its_budget_when_parity_cannot_fit_in_the_repair_window() {
        let mut state = State { percent: MAX_PROTECTION_PERCENT, ..State::default() };
        state.set_paced_bitrate(1_400_000);
        assert_eq!(state.effective_percent(), 0);
        state.set_paced_bitrate(MIN_REPAIR_BITRATE + 10_000);
        assert_eq!(state.effective_percent(), 0);
        state.set_paced_bitrate(2_000_000);
        assert_eq!(state.effective_percent(), MAX_PROTECTION_PERCENT);
    }
}
