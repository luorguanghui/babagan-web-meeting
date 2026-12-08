"""Send Annex B HEVC on the existing screen-media DataChannel protocol."""
import json
import queue
import struct
import time


# Keep these in sync with the screen receiver's software-media/protocol.ts.
CONTROL = 'meeting-screen-control-v1'
MEDIA = 'meeting-screen-media-v1'
MEDIA_DEADLINE_MS = 150
HEVC_START_BITRATE = 4_000_000
FRAGMENT_PAYLOAD = 4096 - 32
FRAGMENT_HEADER = struct.Struct('<HBBIIdIHHB3x')
LEVELS = {'1': 30, '2': 60, '2.1': 63, '3': 90, '3.1': 93, '4': 120, '4.1': 123,
          '5': 150, '5.1': 153, '5.2': 156, '6': 180, '6.1': 183, '6.2': 186}


def fragments(data, generation, frame_id, timestamp_us, keyframe):
    count = (len(data) + FRAGMENT_PAYLOAD - 1) // FRAGMENT_PAYLOAD
    for index in range(count):
        start = index * FRAGMENT_PAYLOAD
        header = FRAGMENT_HEADER.pack(0x534d, 1, 0, generation, frame_id, timestamp_us,
                                      len(data), index, count, keyframe)
        yield header + data[start:start + FRAGMENT_PAYLOAD]


class HevcDataChannel:
    def __init__(self, sender, sink):
        self.sender = sender
        self.sink = sink
        self.messages = queue.Queue(16)
        self.control = self.create_channel(CONTROL, ordered=True, protocol='hevc_nvenc')
        self.media = self.create_channel(MEDIA, ordered=False, **{'max-packet-lifetime': MEDIA_DEADLINE_MS})
        self.closed = False
        for channel in (self.control, self.media):
            channel.connect('on-close', self.channel_closed)
        self.control.connect('on-message-string', self.enqueue)
        self.hello = False
        self.ready = False
        self.generation = 0
        self.format = None
        self.frame_id = 0
        self.waiting_keyframe = True
        self.last_key_request = -float('inf')
        self.last_stats = 0
        self.last_sink_drops = 0
        self.encoded_frames = 0
        self.encoded_bytes = 0
        self.dropped_frames = 0
        self.last_sent_us = None
        self.target_bitrate = sender.initial_wire_bitrate
        self.sent_bytes = 0
        self.sent_frames = 0
        self.rate_sample = None
        self.last_rate_drop = -float('inf')
        sender.glib.timeout_add(5, self.tick)

    def create_channel(self, label, **settings):
        options = self.sender.gst.Structure.new_empty('application/data-channel')
        for name, value in settings.items():
            options.set_value(name, value)
        channel = self.sender.peer.emit('create-data-channel', label, options)
        if channel is None:
            raise ValueError('WebRTC HEVC data channel could not start')
        return channel

    def enqueue(self, _, message):
        if len(message) <= 1024:
            try:
                self.messages.put_nowait(message)
            except queue.Full:
                pass

    def channel_closed(self, _):
        self.closed = True

    def send_control(self, kind, **fields):
        if self.control.get_property('ready-state').value_nick != 'open':
            return False
        return self.control.send_string_full(json.dumps({'type': kind, 'generation': self.generation, **fields}))

    def request_keyframe(self):
        now = time.monotonic()
        if now - self.last_key_request >= 0.4:
            self.last_key_request = now
            self.sender.request_keyframe()

    def drain_control(self):
        for _ in range(self.messages.maxsize):
            try:
                raw = self.messages.get_nowait()
            except queue.Empty:
                return
            message = json.loads(raw)
            if not isinstance(message, dict):
                raise ValueError('Invalid HEVC receiver message')
            kind = message.get('type')
            if kind == 'hello':
                if message.get('version') != 1 or not isinstance(message.get('codecs'), list) or 'h265' not in message['codecs']:
                    raise ValueError('Unsupported HEVC data channel receiver')
                if not self.hello:
                    self.hello = True
                    self.request_keyframe()
            elif kind == 'error':
                raise ValueError('HEVC WebCodecs receiver reported a media error')
            elif (self.hello and self.format and type(message.get('generation')) is int
                  and message['generation'] == self.generation):
                if kind == 'ready' and not self.ready:
                    self.ready = True
                    self.last_key_request = -float('inf')
                    self.request_keyframe()
                elif kind == 'keyframe' and self.ready:
                    self.waiting_keyframe = True
                    self.request_keyframe()
                elif kind == 'feedback' and self.ready:
                    self.update_rate(message.get('receivedBytes'), message.get('decodedFrames'))

    def update_rate(self, received, decoded):
        if any(type(value) is not int or not 0 <= value <= 2**53 - 1 for value in (received, decoded)):
            return
        now = time.monotonic()
        prev = self.rate_sample
        if prev and now - prev[0] < 1.5:
            return
        self.rate_sample = (now, self.sent_bytes, self.sent_frames, received, decoded)
        if not prev or received < prev[3] or decoded < prev[4]:
            return
        sent = self.sent_bytes - prev[1]
        frames = self.sent_frames - prev[2]
        if frames < 20 or not sent:
            return
        delivered, output = received - prev[3], decoded - prev[4]
        queued = self.media.get_property('buffered-amount')
        target = self.sender.wire_budget()
        if delivered * 100 < sent * 85 or output * 100 < frames * 80 or queued > target // 128:
            next_target = max(250_000, target * 3 // 4)
            self.last_rate_drop = now
        elif (now - self.last_rate_drop >= 5 and delivered * 100 >= sent * 96
              and output * 100 >= frames * 94 and queued < target // 320):
            next_target = target + target // 8
        else:
            return
        next_target = min(self.sender.requested_bitrate, next_target)
        if next_target != self.target_bitrate:
            self.target_bitrate = next_target
            self.sender.publish_estimate()

    def sample(self, sample):
        gst = self.sender.gst
        buffer = sample.get_buffer()
        keyframe = not buffer.has_flags(gst.BufferFlags.DELTA_UNIT)
        self.encoded_frames += 1
        size = buffer.get_size()
        self.encoded_bytes += size
        if self.hello and keyframe:
            caps = sample.get_caps().get_structure(0)
            width, height = caps.get_int('width')[1], caps.get_int('height')[1]
            level = LEVELS.get(caps.get_string('level'))
            tier = caps.get_string('tier')
            if (level is None or tier not in ('main', 'high') or caps.get_string('profile') != 'main'
                    or not (16 <= width <= 3840 and 16 <= height <= 2160)):
                raise ValueError('Unsupported HEVC WebCodecs format')
            decoder = (f"hev1.1.6.{'H' if tier == 'high' else 'L'}{level}.B0", width, height)
            if decoder != self.format:
                self.generation += 1
                self.frame_id = 0
                self.ready = False
                self.waiting_keyframe = True
                if self.send_control('config', codec=decoder[0], width=width, height=height, audio=False):
                    self.format = decoder
        if not self.ready or (self.waiting_keyframe and not keyframe):
            return
        count = (size + FRAGMENT_PAYLOAD - 1) // FRAGMENT_PAYLOAD
        queued = self.media.get_property('buffered-amount')
        # A slow SCTP path must not accumulate stale pictures.
        limit = max(64 * 1024, self.sender.wire_budget() * MEDIA_DEADLINE_MS // 8000)
        if (not size or count > 256 or size + count * FRAGMENT_HEADER.size + queued > limit
                or self.media.get_property('ready-state').value_nick != 'open'):
            self.dropped_frames += 1
            self.waiting_keyframe = True
            self.request_keyframe()
            return
        if buffer.pts == gst.CLOCK_TIME_NONE:
            return
        timestamp_us = buffer.pts // 1000
        data = buffer.extract_dup(0, size)
        for fragment in fragments(data, self.generation, self.frame_id, timestamp_us, keyframe):
            if not self.media.send_data_full(self.sender.glib.Bytes.new(fragment)):
                raise ValueError('HEVC data channel could not send a fragment')
        self.frame_id += 1
        self.sent_frames += 1
        self.sent_bytes += size + count * FRAGMENT_HEADER.size
        self.waiting_keyframe = False
        self.last_sent_us = timestamp_us

    def tick(self):
        if self.sender.failed:
            return False
        try:
            if self.closed:
                return self.sender.fail('The HEVC data channel closed.')
            self.drain_control()
            drops = self.sink.get_property('dropped')
            if drops > self.last_sink_drops and self.ready:
                self.waiting_keyframe = True
                self.request_keyframe()
            self.last_sink_drops = drops
            for _ in range(2):
                sample = self.sink.emit('try-pull-sample', 0)
                if sample is None:
                    break
                self.sample(sample)
            now = time.monotonic()
            if self.format and now - self.last_stats >= 1:
                _, width, height = self.format
                self.send_control('stats', rawFrames=self.encoded_frames, encodedFrames=self.encoded_frames,
                                  encodedBytes=self.encoded_bytes, queueDrops=self.dropped_frames + drops,
                                  expiredDrops=0, encodeMs=0, filter=1, width=width, height=height)
                self.last_stats = now
        except ValueError as error:
            return self.sender.fail(str(error))
        except self.sender.glib.Error:
            return self.sender.fail('HEVC data channel could not deliver video.')
        return True
