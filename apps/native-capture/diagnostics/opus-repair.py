"""Headless Windows P2P loopback. Synthetic video and audio, no desktop capture, speakers or input."""
from argparse import ArgumentParser
from array import array
from collections import Counter, OrderedDict
import json
from pathlib import Path
import random
from statistics import median
import subprocess
import sys
import time
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'gstreamer'))
import gpu_video
import receiver
import sender

parser = ArgumentParser(description=__doc__)
parser.add_argument('--plain', action='store_true', help='simulate a receiver that declines RED')
parser.add_argument('--auto-feedback', action='store_true', help='compare with automatic RTCP bandwidth from startup')
mode = parser.add_mutually_exclusive_group()
mode.add_argument('--control', action='store_true', help='force immediate video, without sending input')
mode.add_argument('--adaptive-control', action='store_true', help='apply the web control policy to real receiver stats')
parser.add_argument('--seconds', type=int, default=12)
parser.add_argument('--codec', choices=['h264', 'av1', 'h265'], default='h264')
parser.add_argument('--pattern', choices=['ball', 'snow'], default='ball')
parser.add_argument('--mbps', choices=[8, 10, 15, 20], type=int, default=10)
parser.add_argument('--loss', type=float, help='random audio loss in [0,1] instead of the fixed burst pattern')
parser.add_argument('--video-loss', type=float, default=0, help='also discard a fraction of primary video packets')
parser.add_argument('--reorder-ms', type=int, choices=[0, 30, 60, 100], default=0,
                    help='delay every 25th non-lost audio packet before RED decoding')
args = parser.parse_args()
if args.seconds < 6 or (args.loss is not None and not 0 <= args.loss <= 1) or not 0 <= args.video_loss <= 1:
    parser.error('Use at least six seconds and a loss fraction between 0 and 1')
if args.auto_feedback:
    receiver.INITIAL_PROBE_BITRATE = 0

runtime = sender.load_gstreamer()
glib, gst = runtime[:2]
finished = False
rng = random.Random(2431)
video_rng = random.Random(718)
counts = Counter()
lost_opus = OrderedDict()
delayed = set()
decoded = OrderedDict()
waits = []
offsets = []
initial = {}
policy = None
frames = []
errors = []
anchor = None
started = None
# 1/2/3/5 consecutive losses, separated by enough time for normal output.
losses = {base + i for base, length in [(50, 1), (100, 2), (150, 3), (200, 5)] for i in range(length)}


def finish():
    global finished
    finished = True
    return False


def fail(message):
    errors.append(str(message))
    return finish()


def pattern(gst, pipeline, *, codec, width, height, fps, bitrate_bps, **_options):
    src = gst.parse_bin_from_description(
        f'videotestsrc is-live=true pattern={args.pattern} ! video/x-raw,format=BGRA,width={width},height={height},'
        f'framerate={fps}/1 ! d3d11upload', True)
    return gpu_video._build(gst, pipeline, src, codec, width, height, fps, bitrate_bps, None)


def wire(pad, info):
    buf = info.get_buffer()
    pt = buf.extract_dup(1, 1)[0] & 127
    if started is not None and args.video_loss and pt == sender.VIDEO_PAYLOAD:
        counts['videoPackets'] += 1
        if video_rng.random() < args.video_loss:
            counts['injectedVideoLosses'] += 1
            return gst.PadProbeReturn.DROP
    if started is None or pt not in (111, 63):
        return gst.PadProbeReturn.OK
    seq = int.from_bytes(buf.extract_dup(2, 2), 'big')
    if seq in delayed:
        delayed.remove(seq)
        return gst.PadProbeReturn.OK
    index = counts['audioPackets']
    counts['audioPackets'] += 1
    counts['redPackets'] += int(pt == 63)
    counts['audioRtpBytes'] += buf.get_size()
    if (rng.random() < args.loss if args.loss is not None else index % 250 in losses):
        # This fixture uses 20 ms CBR packets. The primary block is last.
        lost_opus[seq] = buf.extract_dup(buf.get_size() - 320, 320)
        if len(lost_opus) > 64:
            lost_opus.popitem(last=False)
        counts['injectedLosses'] += 1
        return gst.PadProbeReturn.DROP
    if args.reorder_ms and index % 25 == 12:
        copy = buf.copy_deep()
        delayed.add(seq)
        counts['delayedPackets'] += 1

        def deliver():
            if not finished:
                pad.chain(copy)
            return False

        glib.timeout_add(args.reorder_ms, deliver)
        return gst.PadProbeReturn.DROP
    return gst.PadProbeReturn.OK


def after_jitter(_pad, info):
    buf = info.get_buffer()
    seq = int.from_bytes(buf.extract_dup(2, 2), 'big')
    if seq in lost_opus:
        original = lost_opus.pop(seq)
        if buf.extract_dup(buf.get_size() - 320, 320) == original:
            counts['exactOpusRepairs'] += 1
        else:
            glib.idle_add(fail, 'Reconstructed Opus did not match the lost payload')
    return gst.PadProbeReturn.OK


def pcm(_sink, buf, pad):
    if started is not None:
        if pad.get_current_caps().get_structure(0).get_string('format') != 'S16LE':
            glib.idle_add(fail, 'Expected signed 16-bit PCM')
            return
        samples = array('h', buf.extract_dup(0, buf.get_size()))
        counts['pcmBlocks'] += 1
        # Measure 5 ms windows within the continuous 0.5 peak sine test.
        for i in range(0, len(samples) - 479, 480):
            peak = max(map(abs, samples[i:i + 480]))
            if peak < 8192:
                counts['attenuatedMs'] += 5
            if peak < 300:
                counts['quietMs'] += 5


def on_decoded(_pad, info):
    decoded[info.get_buffer().pts] = time.perf_counter()
    if len(decoded) > 128:
        decoded.popitem(last=False)
    return gst.PadProbeReturn.OK


def on_frame(_sink, buf, _pad):
    now = time.perf_counter()
    arrived = decoded.pop(buf.pts, None)
    if started is None or finished:
        return
    frames.append(now)
    if arrived is not None and now > started + 1:
        waits.append((now - arrived) * 1000)
        audio = rx.audio_output.get_property('last-sample')
        if audio and gst.CLOCK_TIME_NONE not in (audio.get_buffer().pts, buf.pts):
            offsets.append(abs(buf.pts - audio.get_buffer().pts) / gst.MSECOND)


class Headless(receiver.Receiver):
    def attach_video(self, pad, codec, caps):
        super().attach_video(pad, codec, caps)
        self.video_output_queue.get_static_pad('sink').add_probe(gst.PadProbeType.BUFFER, on_decoded)

    def make(self, name):
        if name != 'd3d11videosink':
            return super().make(name)
        self.video_overlay = Mock()
        sink = super().make('fakesink')
        sink.set_property('signal-handoffs', True)
        sink.connect('handoff', on_frame)
        setter = sink.set_property
        sink.set_property = lambda key, value: setter(key, value) if sink.find_property(key) else None
        return sink

    def attach_audio(self, pad):
        pad.add_probe(gst.PadProbeType.BUFFER, after_jitter)
        super().attach_audio(pad)
        self.audio_output.set_property('signal-handoffs', True)
        self.audio_output.connect('handoff', pcm)


def receive(kind, **fields):
    if kind == 'candidate' and fields['candidate']:
        tx.command(dict(type='candidate', **fields))


class Events:
    def emit(self, kind, **fields):
        glib.idle_add(self.handle, kind, fields)

    def handle(self, kind, fields):
        try:
            if kind == 'offer':
                rx.command(dict(type='offer', sdp=fields['sdp']))
                if args.plain:
                    rx.audio_red_offered = False
                answer = rx.command(dict(type='answer'))
                rx.command(dict(type='local', sdp=answer))
                tx.command(dict(type='answer', sdp=answer))
            elif kind == 'candidate':
                rx.command(dict(type='candidate', **fields))
            elif kind == 'error':
                fail('native sender failed')
        except Exception as exc:
            fail(exc)
        return False


def send_audio(sink):
    global anchor
    buf = sink.emit('pull-sample').get_buffer()
    if anchor is None:
        anchor = time.time_ns() - buf.pts - 25 * gst.MSECOND
    tx.push(b'A', ((anchor + buf.pts) // 1000).to_bytes(8, 'big') + buf.extract_dup(0, buf.get_size()))
    return gst.FlowReturn.OK


def begin():
    global started
    if not rx.audio_decoder or rx.decoded_frames < 30:
        return True
    # BUNDLE receives both tracks here after SRTP, before TWCC, RTX, RED
    # and jitter buffering. The sender sees feedback for the impaired stream.
    pad = rx.peer.get_by_name('rtpbin').get_static_pad('recv_rtp_sink_0')
    if pad is None:
        return fail('Receiver has no bundled RTP input')
    pad.add_probe(gst.PadProbeType.BUFFER, wire)
    if args.control or args.adaptive_control:
        tx.observe_audio_control('{"type":"granted","id":"synthetic"}')
        rx.command(dict(type='interactive-playout', enabled=args.control, active=True))
        if policy:
            glib.timeout_add(1000, update_policy)
    counts.update(exactOpusRepairs=0, injectedLosses=0, attenuatedMs=0, quietMs=0)
    counts['startupOverruns'] = rx.audio_queue_overruns
    initial.update(tx.gpu_video.stats())
    started = time.perf_counter()
    glib.timeout_add(1000 * args.seconds, finish)
    return False


def update_policy():
    try:
        policy.stdin.write(json.dumps(rx.stats()) + '\n')
        policy.stdin.flush()
        command = json.loads(policy.stdout.readline())
        if command:
            rx.command(dict(type='interactive-playout', **command))
        counts['immediateSamples' if rx.interactive_playout else 'protectedSamples'] += 1
    except (OSError, ValueError, RuntimeError) as error:
        return fail(error)
    return True


def timeout():
    if started is None:
        return fail(f'startup timeout: connected={tx.last_state and tx.last_state[0]}, '
                    f'decoded={rx.decoded_frames}, audio={rx.audio_decoder is not None}')
    return False


def p95(values):
    return round(sorted(values)[(len(values) * 95 + 99) // 100 - 1], 2) if values else None


tx = sender.Sender(runtime, Events())
src = gst.parse_launch('audiotestsrc is-live=true samplesperbuffer=960 wave=sine volume=0.5 ! '
                       'audio/x-raw,rate=48000,channels=2 ! opusenc audio-type=restricted-lowdelay '
                       'bitrate-type=cbr bitrate=128000 ! appsink name=audio emit-signals=true sync=false')
src.get_by_name('audio').connect('new-sample', send_audio)
# In-process host candidates only. Never configure STUN/TURN or open a native surface.
with patch.object(receiver, 'ReceiverWindow'), patch.object(receiver, 'configure_ice_servers', return_value=()):
    rx = Headless(dict(window='1', policy='all'), receive, fail, audio_sink='fakesink')
rx.selected = True
rx.visible = True
try:
    if args.adaptive_control:
        # Reuse the installed tsx loader. No browser, user desktop or real grant is involved.
        policy = subprocess.Popen(['node', '--import', 'tsx', str(Path(__file__).with_name('control-playout.mjs').resolve())],
                                  cwd=Path(__file__).resolve().parents[2] / 'api', stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, text=True)
    with patch.object(sender, 'configure_ice_servers', return_value=()), patch.object(gpu_video, 'create', pattern):
        tx.start(dict(width=1920, height=1080, frameRate=60, codec=args.codec, audio=True,
                      remoteControl=args.control or args.adaptive_control,
                      maxBitrate=args.mbps * 1_000_000, iceTransportPolicy='all', iceServers=[], gpu={'monitorHandle': '1'}))
    src.set_state(gst.State.PLAYING)
    glib.timeout_add(100, begin)
    glib.timeout_add(15_000, timeout)
    context = glib.MainContext.default()
    while not finished:
        context.iteration(True)
    if errors:
        raise RuntimeError(errors)
    duration = time.perf_counter() - started
    gpu = tx.gpu_video.stats()
    stats = rx.audio_decoder.get_property('stats')
    sound = next((item for item in rx.stats() if item.get('type') == 'inbound-rtp'
                  and item.get('ssrc') == rx.audio_ssrc), {})
    jitter = rx.jitter[rx.audio_ssrc][0].get_property('stats')
    video_jitter = rx.jitter[rx.video_ssrc][0].get_property('stats')
    gaps = [(b - a) * 1000 for a, b in zip(frames, frames[1:])]
    if not gaps or not counts['audioPackets'] or not counts['pcmBlocks']:
        raise RuntimeError('Missing video, wire or PCM samples')
    print(json.dumps(dict(**vars(args), **counts, videoFps=round(len(frames) / duration, 2),
                          videoMbps=round(8 * (gpu['encodedBytes'] - initial['encodedBytes']) / duration / 1e6, 2),
                          captureToRtpP95Ms=gpu.get('captureToRtpP95Ms'), afterDecodeP95Ms=p95(waits),
                          avOffsetP95Ms=p95(offsets), frameGapP95Ms=p95(gaps),
                          reconstructed=sound.get('nativeAudioRecoveredPackets'),
                          videoMissing=video_jitter.get_value('num-lost'), rtx=video_jitter.get_value('rtx-success-count'),
                          keyframes=gpu['keyframes'] - initial['keyframes'], videoFec=tx.fec_negotiated,
                          frameGapMedianMs=round(median(gaps), 2), frameGapMaxMs=round(max(gaps), 2),
                          plcMs=stats.get_value('plc-duration') / gst.MSECOND, late=jitter.get_value('num-late'),
                          lost=jitter.get_value('num-lost'), queueOverruns=rx.audio_queue_overruns - counts['startupOverruns'],
                          redActive=tx.audio_red_active, videoTarget=tx.video_bitrate,
                          distance=tx.audio_red_encoder.get_property('distance') if tx.audio_red_encoder else 0)))
    if tx.audio_red_active == args.plain:
        raise RuntimeError('Unexpected RED negotiation')
    if not args.plain and counts['redPackets'] == 0:
        raise RuntimeError('RED negotiated without RED traffic')
    if rx.feedback_timer is not None:
        raise RuntimeError('Initial RTCP bandwidth override did not expire')
finally:
    src.set_state(gst.State.NULL)
    if tx.gpu_video:
        tx.gpu_video.stop()
    for pipeline in (tx.pipeline, rx.pipeline):
        if pipeline is not None:
            pipeline.set_state(gst.State.NULL)
    if policy:
        policy.stdin.close()
        try:
            policy.wait(3)
        except subprocess.TimeoutExpired:
            policy.kill()
            policy.wait()
