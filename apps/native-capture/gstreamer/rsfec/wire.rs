// SPDX-License-Identifier: MPL-2.0

use super::codec::{self, MAX_DATA_SYMBOLS, MAX_REPAIR_SYMBOLS};
use std::{
    collections::{HashMap, VecDeque},
    time::{Duration, Instant},
};

pub(super) const VIDEO_PT: u8 = 96;
pub(super) const REPAIR_PT: u8 = 126;
pub(super) const MAX_PROTECTION_PERCENT: u32 = 35;
const HEADER_SIZE: usize = 10;
const LENGTH_SIZE: usize = 2;
const MAX_SYMBOL_SIZE: usize = 1180;
const RTP_OVERHEAD: usize = 20; // fixed RTP header and one-byte TWCC extension
const SEND_WINDOW_MS: usize = 12;
const HEAVY_LOSS_SEND_WINDOW_MS: usize = 16;
const HEAVY_LOSS_PROTECTION_PERCENT: usize = 28;
pub(super) const MIN_REPAIR_BITRATE: u32 =
    ((2 * (RTP_OVERHEAD + MAX_SYMBOL_SIZE) + HEADER_SIZE) * 8000).div_ceil(SEND_WINDOW_MS) as u32;
const MAX_CREDIT: usize = MAX_REPAIR_SYMBOLS * (RTP_OVERHEAD + HEADER_SIZE + MAX_SYMBOL_SIZE) * 100;
const RETENTION: Duration = Duration::from_millis(120);
const REPAIR_GRACE_HOLD: Duration = Duration::from_millis(250);
const MAX_CACHED_PACKETS: usize = 512;
const MAX_PENDING_BLOCKS: usize = 64;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct Protection {
    pub delta: u32,
    pub keyframe: u32,
}

impl Protection {
    pub const BASE: Self = Self { delta: 5, keyframe: 8 };
    pub const MAX: Self = Self { delta: MAX_PROTECTION_PERCENT, keyframe: MAX_PROTECTION_PERCENT };

    pub fn from_loss(total: usize, lost: usize) -> Self {
        // Short RTP blocks need more parity than larger blocks to tolerate the
        // same losses. Give keyframes a higher limit within the shared budget.
        Self {
            delta: (Self::BASE.delta + (350 * lost / total) as u32).min(MAX_PROTECTION_PERCENT),
            keyframe: (Self::BASE.keyframe + (450 * lost / total) as u32).min(MAX_PROTECTION_PERCENT),
        }
    }

    pub const fn budget(self) -> u32 {
        self.delta + (self.keyframe - self.delta).div_ceil(4)
    }
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub(super) struct PacketId {
    pub ssrc: u32,
    pub timestamp: u32,
    pub sequence: u16,
}

impl PacketId {
    fn offset(self, index: usize) -> Self {
        Self { sequence: self.sequence.wrapping_add(index as u16), ..self }
    }

    fn index_in(self, first: Self, size: usize) -> bool {
        self.ssrc == first.ssrc
            && self.timestamp == first.timestamp
            && (self.sequence.wrapping_sub(first.sequence) as usize) < size
    }
}

pub(super) fn repair_ssrc(media_ssrc: u32) -> u32 {
    (media_ssrc ^ 0x8000_0000).max(1)
}

pub(super) struct MediaPacket<'a> {
    pub id: PacketId,
    pub marker: bool,
    pub payload: &'a [u8],
}

impl MediaPacket<'_> {
    fn symbol(&self) -> Option<Vec<u8>> {
        if self.payload.is_empty() || self.payload.len() > MAX_SYMBOL_SIZE - LENGTH_SIZE {
            return None;
        }
        let mut symbol = Vec::with_capacity(LENGTH_SIZE + self.payload.len());
        let header = self.payload.len() as u16 | (u16::from(self.marker) << 15);
        symbol.extend_from_slice(&header.to_be_bytes());
        symbol.extend_from_slice(self.payload);
        Some(symbol)
    }
}

pub(super) struct RecoveredPacket {
    pub id: PacketId,
    pub marker: bool,
    pub payload: Vec<u8>,
}

impl RecoveredPacket {
    fn from_symbol(id: PacketId, symbol: &[u8]) -> Option<Self> {
        let bits = u16::from_be_bytes(symbol.get(..2)?.try_into().ok()?);
        let length = usize::from(bits & 0x7fff);
        let end = LENGTH_SIZE + length;
        if length == 0 || end > symbol.len() || symbol[end..].iter().any(|&byte| byte != 0) {
            return None;
        }
        Some(Self { id, marker: bits & 0x8000 != 0, payload: symbol[LENGTH_SIZE..end].to_vec() })
    }
}

pub(super) struct EncodedRepair {
    pub id: PacketId,
    pub bytes: Vec<u8>,
}

struct SenderBlock {
    first: PacketId,
    data: Vec<Vec<u8>>,
    max_len: usize,
}

struct RetainedBlock {
    block: SenderBlock,
    completed_at: Instant,
    rows: usize,
    protected_rtx: bool,
}

fn encode_repair(block: &SenderBlock, row: usize, dense: bool, sequence: &mut u16) -> EncodedRepair {
    let id = PacketId {
        ssrc: repair_ssrc(block.first.ssrc),
        timestamp: block.first.timestamp,
        sequence: *sequence,
    };
    *sequence = sequence.wrapping_add(1);
    let mut bytes = Vec::with_capacity(HEADER_SIZE + block.max_len);
    bytes.extend_from_slice(&[1, block.data.len() as u8, row as u8, u8::from(dense)]);
    bytes.extend_from_slice(&block.first.sequence.to_be_bytes());
    bytes.extend_from_slice(&block.first.ssrc.to_be_bytes());
    bytes.extend(codec::encode(&block.data, row));
    EncodedRepair { id, bytes }
}

#[derive(Default)]
pub(super) struct Encoder {
    block: Option<SenderBlock>,
    retained: VecDeque<RetainedBlock>,
    credit: usize,
    keyframe_credit: usize,
    rtx_credit: usize,
    sequence: u16,
}

impl Encoder {
    pub fn clear_block(&mut self) {
        // Keep the repair stream's sequence monotonic while its SRTP session is alive.
        self.block = None;
        self.retained.clear();
        self.credit = 0;
        self.keyframe_credit = 0;
        self.rtx_credit = 0;
    }

    pub fn media(
        &mut self, now: Instant, packet: &MediaPacket, protection: Protection, keyframe: bool, paced_bitrate: u32,
    ) -> Vec<EncodedRepair> {
        let Some(symbol) = packet.symbol() else {
            self.block = None;
            return Vec::new();
        };
        let budget_percent = protection.budget() as usize;
        // Reserve RTX parity out of the same byte budget. On lightly lossy links,
        // most of that budget is available before the first retransmission.
        let rtx_percent = budget_percent.saturating_sub(12).div_ceil(5).min(3);
        let primary_percent = (protection.delta as usize).saturating_sub(rtx_percent);
        let keyframe_percent = (protection.keyframe as usize).saturating_sub(rtx_percent);
        let keyframe_budget = budget_percent - protection.delta as usize;
        // Under sustained loss, parity shared across more fragments tolerates
        // erasures better than the same rows split between two small blocks.
        let window_ms = if budget_percent >= HEAVY_LOSS_PROTECTION_PERCENT {
            HEAVY_LOSS_SEND_WINDOW_MS
        } else {
            SEND_WINDOW_MS
        };
        let window_bytes = paced_bitrate as usize * window_ms / 8000;
        let maximum_packet = RTP_OVERHEAD + HEADER_SIZE + MAX_SYMBOL_SIZE;
        let max_data = (window_bytes / maximum_packet * 100 / (100 + budget_percent))
            .clamp(1, MAX_DATA_SYMBOLS);
        let media_bytes = RTP_OVERHEAD + packet.payload.len();
        self.credit = MAX_CREDIT.min(self.credit + media_bytes * primary_percent);
        self.keyframe_credit = MAX_CREDIT.min(self.keyframe_credit + media_bytes * keyframe_budget);
        self.rtx_credit = (MAX_CREDIT / 2).min(self.rtx_credit + media_bytes * rtx_percent);
        if self.block.as_ref().is_none_or(|block| block.first.offset(block.data.len()) != packet.id) {
            self.block = Some(SenderBlock {
                first: packet.id,
                data: Vec::with_capacity(max_data),
                max_len: 0,
            });
        }
        let block = self.block.as_mut().unwrap();
        block.max_len = block.max_len.max(symbol.len());
        block.data.push(symbol);
        if !packet.marker && block.data.len() < max_data {
            return Vec::new();
        }
        let block = self.block.take().unwrap();
        let repair_size = RTP_OVERHEAD + HEADER_SIZE + block.max_len;
        let cost = repair_size * 100;
        let media_size: usize = block.data.iter().map(|symbol| RTP_OVERHEAD + symbol.len() - LENGTH_SIZE).sum();
        let row_limit = MAX_REPAIR_SYMBOLS.min(window_bytes.saturating_sub(media_size) / repair_size);
        let primary_rows = (self.credit / cost).min(row_limit)
            .min((block.data.len() * primary_percent).div_ceil(100));
        // Early keyframe rows spend their own part of the shared budget. They
        // cannot take the ordinary rows that protect later fragments of the frame.
        let keyframe_rows = if keyframe && keyframe_budget > 0 {
            (self.keyframe_credit / cost).min(row_limit - primary_rows)
                .min((block.data.len() * keyframe_percent).div_ceil(100).saturating_sub(primary_rows))
        } else { 0 };
        self.credit -= primary_rows * cost;
        self.keyframe_credit -= keyframe_rows * cost;
        let rows = primary_rows + keyframe_rows;
        let dense_repair = block.data.len() >= 4 && rows >= 2;
        let repairs = (0..rows)
            .map(|row| encode_repair(&block, row, dense_repair, &mut self.sequence))
            .collect();
        self.expire_retained(now);
        if self.retained.len() == MAX_PENDING_BLOCKS {
            self.retained.pop_front();
        }
        self.retained.push_back(RetainedBlock { block, completed_at: now, rows, protected_rtx: false });
        repairs
    }

    pub fn retransmission(&mut self, now: Instant, timestamp: u32, payload: &[u8], paced_bitrate: u32) -> Option<EncodedRepair> {
        let sequence = u16::from_be_bytes(payload.get(..2)?.try_into().ok()?);
        self.expire_retained(now);
        let retained = self.retained.iter_mut().rev().find(|block| {
            let offset = sequence.wrapping_sub(block.block.first.sequence) as usize;
            block.block.first.timestamp == timestamp
                && block.block.data.get(offset).is_some_and(|symbol| symbol[LENGTH_SIZE..] == payload[2..])
        })?;
        if retained.protected_rtx || retained.rows == MAX_REPAIR_SYMBOLS {
            return None;
        }
        let repair_size = RTP_OVERHEAD + HEADER_SIZE + retained.block.max_len;
        let cost = repair_size * 100;
        let window_bytes = paced_bitrate as usize * SEND_WINDOW_MS / 8000;
        if cost > self.rtx_credit || repair_size + RTP_OVERHEAD + payload.len() > window_bytes {
            return None;
        }
        self.rtx_credit -= cost;
        retained.protected_rtx = true;
        // RTX carries the original symbol, including its original sequence number.
        // An extra row for that block protects it with the existing parity format.
        Some(encode_repair(&retained.block, retained.rows, false, &mut self.sequence))
    }

    fn expire_retained(&mut self, now: Instant) {
        while self.retained.front().is_some_and(|block| now.duration_since(block.completed_at) > RETENTION) {
            self.retained.pop_front();
        }
    }
}

struct PendingBlock {
    first: PacketId,
    data_symbols: usize,
    width: usize,
    started: Instant,
    rows: [Option<Vec<u8>>; MAX_REPAIR_SYMBOLS],
}

#[derive(Default)]
pub(super) struct Decoder {
    media_order: VecDeque<(Instant, PacketId)>,
    media: HashMap<PacketId, Vec<u8>>,
    blocks: VecDeque<PendingBlock>,
    last_dense_repair: Option<Instant>,
}

impl Decoder {
    pub fn prefer_fec_grace(&self, now: Instant) -> bool {
        self.last_dense_repair.is_some_and(|at| now.duration_since(at) <= REPAIR_GRACE_HOLD)
    }

    pub fn media(&mut self, now: Instant, packet: &MediaPacket) -> Vec<RecoveredPacket> {
        let Some(symbol) = packet.symbol() else { return Vec::new() };
        self.expire(now);
        self.remember(now, packet.id, symbol);
        let index = self.blocks.iter().position(|block| packet.id.index_in(block.first, block.data_symbols));
        index.map_or_else(Vec::new, |index| self.recover(now, index))
    }

    pub fn parity(&mut self, now: Instant, repair_id: PacketId, payload: &[u8]) -> Vec<RecoveredPacket> {
        if !(HEADER_SIZE + LENGTH_SIZE + 1..=HEADER_SIZE + MAX_SYMBOL_SIZE).contains(&payload.len())
            || payload[0] != 1 || payload[3] > 1
        {
            return Vec::new();
        }
        let data_symbols = payload[1] as usize;
        let row = payload[2] as usize;
        let first = PacketId {
            ssrc: u32::from_be_bytes(payload[6..10].try_into().unwrap()),
            timestamp: repair_id.timestamp,
            sequence: u16::from_be_bytes(payload[4..6].try_into().unwrap()),
        };
        if !(1..=MAX_DATA_SYMBOLS).contains(&data_symbols)
            || row >= MAX_REPAIR_SYMBOLS || repair_ssrc(first.ssrc) != repair_id.ssrc
        {
            return Vec::new();
        }

        self.expire(now);
        let bytes = &payload[HEADER_SIZE..];
        let index = if let Some(index) = self.blocks.iter().position(|block| block.first == first) {
            index
        } else {
            if self.blocks.len() == MAX_PENDING_BLOCKS {
                self.blocks.pop_front();
            }
            self.blocks.push_back(PendingBlock {
                first, data_symbols, width: bytes.len(), started: now, rows: Default::default(),
            });
            self.blocks.len() - 1
        };
        let block = &mut self.blocks[index];
        if block.data_symbols != data_symbols || block.width != bytes.len() || block.rows[row].is_some() {
            return Vec::new();
        }
        if payload[3] == 1 {
            self.last_dense_repair = Some(now);
        }
        block.rows[row] = Some(bytes.to_vec());
        self.recover(now, index)
    }

    fn remember(&mut self, now: Instant, id: PacketId, symbol: Vec<u8>) {
        if self.media.contains_key(&id) {
            return;
        }
        if self.media_order.len() == MAX_CACHED_PACKETS {
            let (_, oldest) = self.media_order.pop_front().unwrap();
            self.media.remove(&oldest);
        }
        self.media.insert(id, symbol);
        self.media_order.push_back((now, id));
    }

    fn expire(&mut self, now: Instant) {
        while self.media_order.front().is_some_and(|(born, _)| now.duration_since(*born) > RETENTION) {
            let (_, id) = self.media_order.pop_front().unwrap();
            self.media.remove(&id);
        }
        while self.blocks.front().is_some_and(|block| now.duration_since(block.started) > RETENTION) {
            self.blocks.pop_front();
        }
    }

    fn recover(&mut self, now: Instant, index: usize) -> Vec<RecoveredPacket> {
        let block = &self.blocks[index];
        let missing: Vec<_> = (0..block.data_symbols)
            .filter(|&offset| !self.media.contains_key(&block.first.offset(offset)))
            .collect();
        if missing.is_empty() {
            self.blocks.remove(index);
            return Vec::new();
        }
        if missing.len() > block.rows.iter().flatten().count() {
            return Vec::new();
        }
        let block = self.blocks.remove(index).unwrap();
        let mut symbols: Vec<_> = (0..block.data_symbols)
            .map(|offset| self.media.get(&block.first.offset(offset)).cloned())
            .collect();
        let rows: Vec<_> = block.rows.iter().enumerate()
            .filter_map(|(i, row)| row.as_deref().map(|bytes| (i, bytes)))
            .collect();
        if !codec::repair(&mut symbols, &rows) {
            return Vec::new();
        }
        let mut recovered = Vec::with_capacity(missing.len());
        for &offset in &missing {
            let id = block.first.offset(offset);
            let bytes = symbols[offset].as_deref().unwrap();
            let Some(packet) = RecoveredPacket::from_symbol(id, bytes) else { return Vec::new() };
            recovered.push(packet);
        }
        for offset in missing {
            self.remember(now, block.first.offset(offset), symbols[offset].take().unwrap());
        }
        recovered
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extra_keyframe_parity_does_not_leave_the_frame_tail_unprotected() {
        let now = Instant::now();
        let protection = Protection { delta: 19, keyframe: 26 };
        for keyframe in [false, true] {
            let mut sender = Encoder { credit: MAX_CREDIT, keyframe_credit: MAX_CREDIT, ..Default::default() };
            let mut receiver = Decoder::default();
            let mut repairs = Vec::new();
            for sequence in 0..28 {
                let packet = MediaPacket {
                    id: PacketId { ssrc: 7, timestamp: 90_000, sequence },
                    marker: sequence == 27,
                    payload: &[sequence as u8; 1160],
                };
                repairs.extend(sender.media(now, &packet, protection, keyframe, 10_000_000));
                if !packet.marker {
                    receiver.media(now, &packet);
                }
            }
            let recovered: Vec<_> = repairs.iter().flat_map(|row| receiver.parity(now, row.id, &row.bytes)).collect();
            assert_eq!(recovered.len(), 1, "keyframe: {keyframe}");
            assert!(recovered[0].marker);
        }
    }

    #[test]
    fn heavy_loss_repairs_an_entire_motion_frame_even_when_one_parity_packet_is_lost() {
        let now = Instant::now();
        let mut sender = Encoder { credit: MAX_CREDIT, ..Default::default() };
        let mut receiver = Decoder::default();
        let mut parity = Vec::new();
        for sequence in 0..11 {
            let packet = MediaPacket {
                id: PacketId { ssrc: 7, timestamp: 90_000, sequence },
                marker: sequence == 10,
                payload: &[sequence as u8; 1100],
            };
            parity.extend(sender.media(now, &packet, Protection::MAX, false, 10_000_000));
            if !matches!(sequence, 2 | 5 | 10) {
                receiver.media(now, &packet);
            }
        }
        parity.pop().unwrap();
        let recovered: Vec<_> = parity.iter().flat_map(|row| receiver.parity(now, row.id, &row.bytes)).collect();
        assert_eq!(recovered.iter().map(|packet| packet.id.sequence).collect::<Vec<_>>(), [2, 5, 10]);
        assert!(recovered[2].marker);
    }

    #[test]
    fn reserves_more_repair_rows_for_a_keyframe_from_the_same_credit() {
        let now = Instant::now();
        let mut delta = Encoder { credit: MAX_CREDIT, ..Default::default() };
        let mut key = Encoder { credit: MAX_CREDIT, keyframe_credit: MAX_CREDIT, ..Default::default() };
        let protection = Protection { delta: 11, keyframe: 16 };
        let mut delta_rows = 0;
        let mut key_rows = 0;
        for sequence in 0..10 {
            let packet = MediaPacket {
                id: PacketId { ssrc: 7, timestamp: 90_000, sequence },
                marker: sequence == 9,
                payload: &[sequence as u8; 1100],
            };
            delta_rows += delta.media(now, &packet, protection, false, 12_000_000).len();
            key_rows += key.media(now, &packet, protection, true, 12_000_000).len();
        }
        assert_eq!((delta_rows, key_rows), (1, 2));
    }

    #[test]
    fn repairs_wrapped_sequence_and_frame_marker_from_reordered_repair() {
        let time = Instant::now();
        let mut sender = Encoder { credit: MAX_CREDIT, ..Default::default() };
        let mut receiver = Decoder::default();
        let start = PacketId { ssrc: 7, timestamp: 90_000, sequence: 65_530 };
        let mut parity = Vec::new();
        for index in 0..12 {
            let bytes = vec![index as u8; 90 + index];
            let packet = MediaPacket { id: start.offset(index), marker: index == 11, payload: &bytes };
            parity.extend(sender.media(time, &packet, Protection::MAX, true, 40_000_000));
            if index < 11 && ![3, 8].contains(&index) {
                assert!(receiver.media(time, &packet).is_empty());
            }
        }
        let mut recovered = Vec::new();
        for repair in parity.iter().rev() {
            recovered.extend(receiver.parity(time, repair.id, &repair.bytes));
        }
        assert!(receiver.prefer_fec_grace(time));
        assert!(!receiver.prefer_fec_grace(time + REPAIR_GRACE_HOLD + Duration::from_millis(1)));
        assert_eq!(recovered.len(), 3);
        assert_eq!(recovered[0].id.sequence, 65_533);
        assert_eq!(recovered[1].id.sequence, 2);
        assert_eq!(recovered[2].id.sequence, 5);
        assert!(recovered[2].marker);
        assert_eq!(recovered[2].payload, vec![11; 101]);
    }

    #[test]
    fn powers_of_two_remain_valid_ssrc_even_for_high_bit_media() {
        assert_ne!(repair_ssrc(0x8000_0000), 0);
        assert_ne!(repair_ssrc(0x8000_0000), 0x8000_0000);
    }

    #[test]
    fn closes_the_repair_block_early_on_a_low_paced_bitrate() {
        let start = PacketId { ssrc: 7, timestamp: 90_000, sequence: 11 };
        let mut sender = Encoder { credit: MAX_CREDIT, ..Default::default() };
        let data = [12; 1100];
        let first = MediaPacket { id: start, marker: false, payload: &data };
        let now = Instant::now();
        assert!(sender.media(now, &first, Protection::MAX, false, 3_000_000).is_empty());
        let second = MediaPacket { id: start.offset(1), ..first };
        let rows = sender.media(now, &second, Protection::MAX, false, 3_000_000);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].bytes[1], 2);
    }

    #[test]
    fn repair_sent_with_rtx_recovers_the_block_even_when_rtx_is_lost() {
        let now = Instant::now();
        let start = PacketId { ssrc: 7, timestamp: 90_000, sequence: 65_534 };
        let mut encoder = Encoder { credit: MAX_CREDIT, rtx_credit: MAX_CREDIT, ..Default::default() };
        let mut decoder = Decoder::default();
        let mut rows = Vec::new();
        for index in 0..4 {
            let packet = MediaPacket { id: start.offset(index), marker: index == 3, payload: &[index as u8 + 1; 32] };
            rows.extend(encoder.media(now, &packet, Protection { delta: 13, keyframe: 13 }, false, 40_000_000));
            if index == 0 || index == 3 {
                decoder.media(now, &packet);
            }
        }
        let first = rows.pop().unwrap();
        assert!(rows.is_empty());
        assert!(decoder.parity(now, first.id, &first.bytes).is_empty());
        let mut rtx = start.offset(1).sequence.to_be_bytes().to_vec();
        rtx.extend_from_slice(&[2; 32]);
        assert!(encoder.retransmission(now, start.timestamp, &rtx, 1).is_none());
        rtx[2] = 4;
        assert!(encoder.retransmission(now, start.timestamp, &rtx, 40_000_000).is_none());
        rtx[2] = 2;
        let repair = encoder.retransmission(now, start.timestamp, &rtx, 40_000_000).unwrap();
        assert_eq!(repair.bytes[2], 1);
        let recovered = decoder.parity(now, repair.id, &repair.bytes);
        assert_eq!(recovered.iter().map(|p| p.id.sequence).collect::<Vec<_>>(), [65535, 0]);
        assert_eq!(recovered[0].payload, [2; 32]);
        assert_eq!(recovered[1].payload, [3; 32]);
        assert!(encoder.retransmission(now, start.timestamp, &rtx, 40_000_000).is_none());
    }

    #[test]
    fn malformed_and_overdue_parity_cannot_recover_media() {
        let mut decoder = Decoder::default();
        let now = Instant::now();
        let primary = PacketId { ssrc: 5, timestamp: 90_000, sequence: 7 };
        let repair = PacketId { ssrc: repair_ssrc(5), timestamp: primary.timestamp, sequence: 12 };
        assert!(decoder.parity(now, repair, &[1; 24]).is_empty());
        decoder.media(now, &MediaPacket { id: primary, marker: false, payload: &[1; 5] });
        let parity = codec::encode(&[vec![0, 5, 1, 1, 1, 1, 1], vec![128, 2, 3, 4]], 0);
        let mut bytes = vec![1, 2, 0, 0, 0, 7, 0, 0, 0, 5];
        bytes.extend(parity);
        assert!(decoder.parity(now + RETENTION + Duration::from_millis(1), repair, &bytes).is_empty());
    }
}
