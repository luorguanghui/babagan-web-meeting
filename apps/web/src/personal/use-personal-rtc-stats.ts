import type { P2pTurnProvider, ScreenShareActualVideo } from '@meeting/contracts';
import { useEffect, useState } from 'react';

import { inspectP2pMediaHealth } from '../meeting/p2p-media-health.js';
import type { P2pViewerVideoStatsSource } from '../meeting/p2p-viewer-controller.js';
import { readActualScreenVideo } from '../meeting/screen-share-quality.js';
import { summarizeWebRtcStats, type WebRtcStatsSnapshot } from '../meeting/webrtc-stats.js';

type ReadVideoStatsSource = () => P2pViewerVideoStatsSource | undefined;

interface PersonalRtcStats {
  snapshot?: WebRtcStatsSnapshot;
  actualVideo?: ScreenShareActualVideo;
  mode?: P2pViewerVideoStatsSource['transport'];
  turnProvider?: P2pTurnProvider;
}

const emptyStats: PersonalRtcStats = {};

function sameSource(first?: P2pViewerVideoStatsSource, second?: P2pViewerVideoStatsSource): boolean {
  return first?.key === second?.key && first?.track === second?.track && first?.generation === second?.generation;
}

export function usePersonalRtcStats(enabled: boolean, readSource?: ReadVideoStatsSource): PersonalRtcStats {
  const [reading, setReading] = useState<{
    reader: ReadVideoStatsSource;
    source: P2pViewerVideoStatsSource;
    stats: PersonalRtcStats;
  }>();

  useEffect(() => {
    setReading(undefined);
    if (!enabled || !readSource) return;
    let cancelled = false;
    let activeRead: { source: P2pViewerVideoStatsSource; pending: boolean; previous?: WebRtcStatsSnapshot } | undefined;

    const sample = async () => {
      const source = readSource();
      if (!sameSource(source, activeRead?.source)) {
        activeRead = source && { source, pending: false };
        setReading(undefined);
      }
      const read = activeRead;
      if (!source || !read || read.pending) return;
      read.pending = true;
      try {
        const report = await source.getReport();
        if (cancelled || activeRead !== read || !report) return;
        const latest = readSource();
        if (!latest || !sameSource(source, latest)) return;

        const snapshot = summarizeWebRtcStats([report], read.previous);
        if (!snapshot.receiver) {
          read.previous = undefined;
          setReading(undefined);
          return;
        }
        read.previous = snapshot;
        const { path } = inspectP2pMediaHealth(report);
        const mode = path === 'relay' || snapshot.connection?.selectedCandidateType === 'relay' ? 'turn'
          : path === 'direct' ? 'p2p' : latest.transport;
        setReading({
          reader: readSource, source: latest,
          stats: { snapshot, mode, actualVideo: readActualScreenVideo(latest, 'viewer', snapshot),
            turnProvider: mode === 'turn' ? latest.turnProvider : undefined }
        });
      } catch {
        // A transient browser stats failure is retried on the next sample.
      } finally {
        read.pending = false;
      }
    };

    void sample();
    const timer = window.setInterval(() => { void sample(); }, 1_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [enabled, readSource]);

  return enabled && readSource && reading?.reader === readSource && sameSource(reading.source, readSource())
    ? reading.stats : emptyStats;
}
