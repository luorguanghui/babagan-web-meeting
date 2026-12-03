import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { LanguageProvider } from '../i18n/i18n.js';
import { PersonalDevicesPage } from './personal-devices-page.js';

const remote = vi.hoisted(() => ({
  setVideoHeight: vi.fn(),
  controller: {},
  getVideoStatsSource: vi.fn(),
  readStats: vi.fn(() => ({
    mode: 'turn',
    snapshot: { receiver: { frameWidth: 1920, frameHeight: 1080, roundTripTimeMs: 15 } },
    actualVideo: { codec: 'H264', encoder: 'nvenc', mediaTransport: 'webrtc-rtp' }
  }))
}));

vi.mock('../account/account-context.js', () => ({ useAccount: () => ({ state: { kind: 'ready', account: { username: 'Owner' } } }) }));
vi.mock('../client/client-host.js', () => ({ useClientHost: () => ({ host: { platform: 'android' } }) }));
vi.mock('../personal/personal-devices-context.js', () => ({
  usePersonalDevices: () => ({
    directory: {}, snapshot: { devices: [], active: { role: 'viewer', peer: { id: 'pc', label: 'Office PC' }, viewer: {
      stream: {}, transport: 'turn', control: { phase: 'active' }, videoHeight: 1080, maxVideoHeight: 2160,
      controller: remote.controller, setVideoHeight: remote.setVideoHeight, getVideoStatsSource: remote.getVideoStatsSource
    } } }
  })
}));
vi.mock('../components/screen-stage.js', () => ({
  ScreenStage: ({ children, remoteControl }: { children: ReactNode; remoteControl?: { extraActions?: ReactNode } }) =>
    <section aria-label="Remote screen">{remoteControl?.extraActions}{children}</section>
}));
vi.mock('../personal/use-personal-rtc-stats.js', () => ({ usePersonalRtcStats: remote.readStats }));

afterEach(cleanup);

it('shows connection and encoder statistics on demand and can request 2160p from the remote screen', () => {
  render(<LanguageProvider initialLocale="en"><MemoryRouter><PersonalDevicesPage /></MemoryRouter></LanguageProvider>);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(remote.readStats).toHaveBeenLastCalledWith(false, remote.getVideoStatsSource);
  fireEvent.click(screen.getByRole('button', { name: 'Video quality and connection' }));
  expect(screen.getByRole('dialog')).toBeVisible();
  expect(remote.readStats).toHaveBeenLastCalledWith(true, remote.getVideoStatsSource);
  expect(screen.getByText('NVENC')).toBeVisible();
  const resolution = screen.getByRole('combobox', { name: 'Remote resolution' });
  expect(resolution).toHaveValue('1080');
  fireEvent.change(resolution, { target: { value: '2160' } });
  expect(remote.setVideoHeight).toHaveBeenCalledExactlyOnceWith(2160);
  fireEvent.click(screen.getByRole('button', { name: 'Close panel' }));
  expect(remote.readStats).toHaveBeenLastCalledWith(false, remote.getVideoStatsSource);
});
