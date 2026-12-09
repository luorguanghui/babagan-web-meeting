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
const SEND_WINDOW_MS: usize = 12; // Leave time for the pacer before the receiver's RTX grace expires.
pub(super) const MIN_REPAIR_BITRATE: u32 =
    ((2 * (RTP_OVERHEAD + MAX_SYMBOL_SIZE) + HEADER_SIZE) * 8000).div_ceil(SEND_WINDOW_MS) as u32;
const MAX_CREDIT: usize = MAX_REPAIR_SYMBOLS * (RTP_OVERHEAD + HEADER_SIZE + MAX_SYMBOL_SIZE) * 100;
const RETENTION: Duration = Duration::from_millis(120);
const REPAIR_GRACE_HOLD: Duration = Duration::from_millis(250);
const MAX_CACHED_PACKETS: usize = 512;
const MAX_PENDING_BLOCKS: usize = 64;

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

#[derive(Default)]
pub(super) struct Encoder {
    block: Option<SenderBlock>,
    credit: usize,
    sequence: u16,
}

impl Encoder {
    pub fn clear_block(&mut self) {
        // Keep the repair stream's sequence monotonic while its SRTP session is alive.
        self.block = None;
        self.credit = 0;
    }

    pub fn media(&mut self, packet: &MediaPacket, percent: u32, paced_bitrate: u32) -> Vec<EncodedRepair> {
        let Some(symbol) = packet.symbol() else {
            self.block = None;
            return Vec::new();
        };
        let percent = percent.min(MAX_PROTECTION_PERCENT) as usize;
        let window_bytes = paced_bitrate as usize * SEND_WINDOW_MS / 8000;
        let maximum_packet = RTP_OVERHEAD + HEADER_SIZE + MAX_SYMBOL_SIZE;
        let max_data = (window_bytes / maximum_packet * 100 / (100 + percent))
            .clamp(1, MAX_DATA_SYMBOLS);
        self.credit = MAX_CREDIT.min(self.credit + (RTP_OVERHEAD + packet.payload.len()) * percent);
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
        let rows = (self.credit / cost)
            .min(MAX_REPAIR_SYMBOLS)
            .min(window_bytes.saturating_sub(media_size) / repair_size)
            .min((block.data.len() * percent).div_ceil(100));
        self.credit -= rows * cost;
        let dense_repair = u8::from(block.data.len() >= 4 && rows >= 2);

        (0..rows).map(|row| {
            let id = PacketId {
                ssrc: repair_ssrc(block.first.ssrc),
                timestamp: block.first.timestamp,
                sequence: self.sequence,
            };
            self.sequence = self.sequence.wrapping_add(1);
            let mut bytes = Vec::with_capacity(HEADER_SIZE + block.max_len);
            bytes.extend_from_slice(&[1, block.data.len() as u8, row as u8, dense_repair]);
            bytes.extend_from_slice(&block.first.sequence.to_be_bytes());
            bytes.extend_from_slice(&block.first.ssrc.to_be_bytes());
            bytes.extend(codec::encode(&block.data, row));
            EncodedRepair { id, bytes }
        }).collect()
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
    fn repairs_wrapped_sequence_and_frame_marker_from_reordered_repair() {
        let time = Instant::now();
        let mut sender = Encoder { credit: MAX_CREDIT, ..Default::default() };
        let mut receiver = Decoder::default();
        let start = PacketId { ssrc: 7, timestamp: 90_000, sequence: 65_530 };
        let mut parity = Vec::new();
        for index in 0..12 {
            let bytes = vec![index as u8; 90 + index];
            let packet = MediaPacket { id: start.offset(index), marker: index == 11, payload: &bytes };
            parity.extend(sender.media(&packet, 35, 40_000_000));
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
        assert!(sender.media(&first, 35, 3_000_000).is_empty());
        let second = MediaPacket { id: start.offset(1), ..first };
        let rows = sender.media(&second, 35, 3_000_000);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].bytes[1], 2);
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
