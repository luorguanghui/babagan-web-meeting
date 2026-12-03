import { Download, Monitor, Smartphone } from 'lucide-react';
import { useEffect, useState } from 'react';

import { useI18n } from '../i18n/i18n.js';
import { homeCopy } from './home-copy.js';

type Platform = 'windows' | 'android';
interface ClientRelease { available: true; version: string; url: string; bytes: number; sha256: string; }
type Catalog = Record<Platform, ClientRelease | undefined>;
type DownloadCatalog = Catalog & { androidReinstall: boolean };
const mobileWidth = '(max-width: 767px)';

function useAndroidFirst(): boolean {
  const android = typeof navigator !== 'undefined' && /\bAndroid\b/i.test(navigator.userAgent);
  const [narrow, setNarrow] = useState(() => typeof window !== 'undefined'
    && (typeof window.matchMedia === 'function' ? window.matchMedia(mobileWidth).matches : window.innerWidth <= 767));
  useEffect(() => {
    if (typeof window.matchMedia === 'function') {
      const media = window.matchMedia(mobileWidth);
      const update = () => setNarrow(media.matches);
      update();
      if (typeof media.addEventListener === 'function') {
        media.addEventListener('change', update);
        return () => media.removeEventListener('change', update);
      }
      media.addListener(update);
      return () => media.removeListener(update);
    }
    const update = () => setNarrow(window.innerWidth <= 767);
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  return android || narrow;
}

function readRelease(value: unknown, platform: Platform): ClientRelease | undefined {
  if (!value || typeof value !== 'object') return;
  const release = value as Record<string, unknown>;
  if (release.available !== true) return;
  if (typeof release.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(release.version)
    || typeof release.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(release.sha256)
    || typeof release.bytes !== 'number' || !Number.isSafeInteger(release.bytes) || release.bytes <= 0 || release.bytes > 600_000_000) return;
  const name = platform === 'windows' ? `BabaganClientSetup-${release.version}.exe` : 'Babagan.apk';
  if (release.url !== `/downloads/clients/${platform}/${release.version}/${name}`) return;
  return release as unknown as ClientRelease;
}

export function readClientCatalog(value: unknown): Catalog {
  if (!value || typeof value !== 'object') throw new Error('Invalid client catalog');
  const catalog = value as { schema?: unknown; releases?: unknown };
  if (catalog.schema !== 1 || !catalog.releases || typeof catalog.releases !== 'object') throw new Error('Invalid client catalog');
  const releases = catalog.releases as Record<string, unknown>;
  return { windows: readRelease(releases.windows, 'windows'), android: readRelease(releases.android, 'android') };
}

async function loadClientCatalog(path: string, signal: AbortSignal): Promise<Catalog> {
  const response = await fetch(path, { cache: 'no-store', signal });
  if (!response.ok) throw new Error('Client catalog unavailable');
  return readClientCatalog(await response.json());
}

export function ClientDownloads() {
  const { locale } = useI18n();
  const copy = homeCopy[locale];
  const [catalog, setCatalog] = useState<DownloadCatalog>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const androidFirst = useAndroidFirst();
  const platforms: readonly Platform[] = androidFirst ? ['android', 'windows'] : ['windows', 'android'];
  useEffect(() => {
    const controller = new AbortController();
    void Promise.allSettled([
      loadClientCatalog('/downloads/clients/catalog.json', controller.signal),
      loadClientCatalog('/downloads/clients/windows-current/catalog.json', controller.signal),
      loadClientCatalog('/downloads/clients/android-current/catalog.json', controller.signal)
    ]).then(([legacy, currentWindows, currentAndroid]) => {
      if (controller.signal.aborted) return;
      if (legacy.status === 'rejected' && currentWindows.status === 'rejected' && currentAndroid.status === 'rejected') { setFailed(true); return; }
      const legacyCatalog = legacy.status === 'fulfilled' ? legacy.value : undefined;
      const windows = currentWindows.status === 'fulfilled' ? currentWindows.value.windows : undefined;
      const android = currentAndroid.status === 'fulfilled' ? currentAndroid.value.android : undefined;
      setCatalog({ android: android ?? legacyCatalog?.android, windows: windows ?? legacyCatalog?.windows, androidReinstall: !!android });
    });
    return () => controller.abort();
  }, [attempt]);

  return <div className="client-downloads">
    {platforms.map(platform => {
      const release = catalog?.[platform];
      const Icon = platform === 'windows' ? Monitor : Smartphone;
      const action = platform === 'windows' ? copy.downloadWindows : copy.downloadAndroid;
      return <article className="client-release" key={platform} aria-labelledby={`client-${platform}-title`}>
        <div className="client-platform-icon"><Icon size={24} aria-hidden="true" /></div>
        <div className="client-release-content">
          <h3 id={`client-${platform}-title`}>{copy[platform]}</h3>
          <p>{platform === 'windows' ? copy.windowsDetail : copy.androidDetail}</p>
          {platform === 'android' && catalog?.androidReinstall && <p>{copy.androidReinstall}</p>}
          {release && <p className="client-release-meta">v{release.version} · {(release.bytes / 1024 / 1024).toFixed(1)} {copy.bytes}</p>}
        </div>
        {release ? <a className="client-download-action" href={release.url} download><Download size={16} aria-hidden="true" />{action}</a>
          : <span className="client-release-status">{failed ? copy.unavailableNow : !catalog ? copy.loading : copy.unavailable}</span>}
        {release && <details className="client-checksum"><summary>{copy.checksum}</summary><code>{release.sha256}</code></details>}
      </article>;
    })}
    <div className="client-catalog-status" role="status">
      {failed && <p>{copy.failed} <button className="text-button" type="button" onClick={() => { setFailed(false); setCatalog(undefined); setAttempt(value => value + 1); }}>{copy.retry}</button></p>}
    </div>
  </div>;
}
