// Only for individual LiveKit microphone receivers. Screen audio has its own A/V clock.
export interface VoiceReceiver {
  jitterBufferTarget?: number | null;
  playoutDelayHint?: number;
  getStats?(): Promise<RTCStatsReport>;
}

interface AudioCounters {
  id: string;
  timestamp: number;
  ssrc?: number;
  packetsReceived?: number;
  packetsLost?: number;
  packetsDiscarded?: number;
  totalSamplesReceived?: number;
  concealedSamples?: number;
  silentConcealedSamples?: number;
  concealmentEvents?: number;
  jitter?: number;
}

const baseMs = 40;
const profiles = {
  default: { intervalMs: 1000, maximumMs: 140, moderateMs: 70, severeMs: 100 },
  android: { intervalMs: 500, maximumMs: 220, moderateMs: 80, severeMs: 140 }
} as const;
const noop = () => {};

function delta(now?: number, before?: number): number {
  return now !== undefined && before !== undefined && now >= before ? now - before : 0;
}

function voiceCounters(report: RTCStatsReport): AudioCounters | undefined {
  // getStats() is scoped to one receiver. Never sum simultaneous old/new SSRCs.
  const audio = [...report.values()].filter(s => s.type === 'inbound-rtp' && (s.kind ?? s.mediaType) === 'audio');
  return audio.length === 1 ? audio[0] : undefined;
}

export function watchVoicePlayout(receiver?: VoiceReceiver, source: keyof typeof profiles = 'default'): () => void {
  if (!receiver) return noop;
  const { intervalMs, maximumMs, moderateMs, severeMs } = profiles[source];
  const modern = 'jitterBufferTarget' in receiver;
  if (!modern && !('playoutDelayHint' in receiver)) return noop;
  const read = () => modern ? receiver.jitterBufferTarget : receiver.playoutDelayHint;
  const write = (value: number | null | undefined) => {
    if (modern) receiver.jitterBufferTarget = value ?? null;
    else receiver.playoutDelayHint = value ?? undefined;
  };
  const original = read();
  const floor = Math.max(baseMs, (original ?? 0) * (modern ? 1 : 1000));
  if (floor >= maximumMs) return noop;
  let current = floor;
  let assigned = original;
  let previous: AudioCounters | undefined;
  let damaged = 0, stableMs = 0;
  let stopped = false, busy = false;
  const apply = (ms: number) => {
    if (read() !== assigned) return; // A later owner changed its own preference.
    write(modern ? ms : ms / 1000);
    assigned = read();
    current = ms;
  };
  try { apply(current); } catch { return noop; }

  async function sample() {
    if (stopped || busy || !receiver?.getStats) return;
    busy = true;
    try {
      const stats = await receiver.getStats();
      if (stopped) return;
      const now = voiceCounters(stats), before = previous;
      previous = now;
      const elapsed = now && before ? now.timestamp - before.timestamp : 0;
      if (source === 'android' && now && before && before.id === now.id && before.ssrc === now.ssrc && elapsed === 0) {
        previous = before; // A cached getStats snapshot is not a new measurement.
        return;
      }
      if (!now || !before || before.id !== now.id || before.ssrc !== now.ssrc || elapsed < 250 || elapsed > 3500
        || (now.packetsReceived ?? 0) < (before.packetsReceived ?? 0)
        || (now.totalSamplesReceived ?? 0) < (before.totalSamplesReceived ?? 0)) {
        damaged = stableMs = 0;
        return;
      }

      const received = delta(now.packetsReceived, before.packetsReceived);
      const lost = delta(now.packetsLost, before.packetsLost);
      const discarded = delta(now.packetsDiscarded, before.packetsDiscarded);
      // A gap during DTX is not proof of packet loss. Silent concealment can
      // include comfort noise during pauses, so exclude it from audible damage.
      const samples = delta(now.totalSamplesReceived, before.totalSamplesReceived);
      const audible = Math.max(0, delta(now.concealedSamples, before.concealedSamples)
        - delta(now.silentConcealedSamples, before.silentConcealedSamples));
      if (received + lost < 10 && !(audible && samples)) {
        damaged = stableMs = 0;
        return;
      }
      const concealment = samples ? audible / samples : 0;
      const loss = received + lost >= 10 ? (lost + discarded) / (received + lost) : 0;
      const jitterMs = (now.jitter ?? 0) * 1000;
      const interruptions = delta(now.concealmentEvents, before.concealmentEvents);
      const fragmented = source === 'android' && audible > 0 && interruptions >= 3 && interruptions * 1000 >= elapsed * 3;
      const severe = fragmented || concealment >= .04 || loss >= .08 || jitterMs >= 50;
      if (severe || concealment >= .01 || loss >= .02 || jitterMs >= 25) {
        stableMs = 0;
        damaged++;
        if (!severe && damaged < 2) return;
        const desired = Math.min(maximumMs, Math.max(severe ? severeMs : moderateMs,
          40 + Math.ceil(jitterMs * 2 / 10) * 10));
        if (desired > current) apply(desired);
      } else {
        damaged = 0;
        stableMs += elapsed;
        if (current > floor && stableMs >= 8000) {
          apply(Math.max(floor, current - 20));
          stableMs = 5000;
        }
      }
    } catch {
      previous = undefined;
      damaged = stableMs = 0;
    } finally { busy = false; }
  }

  if (source === 'android' && receiver.getStats) void sample();
  const timer = receiver.getStats ? setInterval(() => { void sample(); }, intervalMs) : undefined;
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    try { if (read() === assigned) write(original); } catch { /* The native receiver has closed. */ }
  };
}
