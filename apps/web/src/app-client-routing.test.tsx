import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router-dom';

const bridge = vi.hoisted(() => ({ platform: undefined as 'windows' | 'android' | undefined }));
vi.mock('./client/client-host.js', () => ({
  useClientHost: () => ({ host: bridge.platform ? { platform: bridge.platform } : undefined, joined: false, update: 'idle' }),
  checkClientUpdate: vi.fn(),
}));
vi.mock('./pages/client-workspace-page.js', () => ({ ClientWorkspacePage: () => <h1>Meeting workspace</h1> }));
vi.mock('./pages/create-meeting-page.js', () => ({ CreateMeetingPage: () => <h1>Create a meeting</h1> }));
vi.mock('./pages/join-lobby-page.js', () => ({ JoinLobbyPage: ({ slug }: { slug: string }) => <h1>Join {slug}</h1> }));

import { App } from './app.js';

function Location() { const value = useLocation(); return <output data-testid="location">{value.pathname + value.search}</output>; }
function open(path: string) { return render(<MemoryRouter initialEntries={[path]}><App /><Location /></MemoryRouter>); }
beforeEach(() => {
  bridge.platform = undefined;
  localStorage.setItem('babagan.locale', 'en');
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => String(input) === '/api/v1/account/session'
    ? Response.json({ account: null })
    : Response.json({ schema: 1, releases: {} })));
});
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

it('returns Android subpages directly to the workspace and never replays tab history', async () => {
  bridge.platform = 'android';
  render(<MemoryRouter initialEntries={['/m/old-room', '/account', '/create']}><App /><Location /></MemoryRouter>);
  const back = () => fireEvent(window, new Event('babagan:back', { cancelable: true }));
  expect(back()).toBe(false);
  expect(screen.getByTestId('location')).toHaveTextContent('/client');
  expect(back()).toBe(true);
  fireEvent.click(await screen.findByRole('link', { name: 'Sign in' }));
  fireEvent.click(screen.getByRole('button', { name: 'Register' }));
  expect(back()).toBe(false);
  expect(screen.getByRole('form', { name: 'Sign in' })).toBeInTheDocument();
  expect(back()).toBe(true);
  expect(screen.getByTestId('location')).toHaveTextContent('/account');
});

it('leaves ordinary browser navigation alone', async () => {
  open('/create');
  await screen.findByRole('link', { name: 'Sign in' });
  expect(fireEvent(window, new Event('babagan:back', { cancelable: true }))).toBe(true);
  expect(screen.getByTestId('location')).toHaveTextContent('/create');
});

it.each(['windows', 'android'] as const)('starts the %s app in its workspace before host info arrives', async platform => {
  bridge.platform = platform;
  open('/');
  expect(screen.getByRole('heading', { name: 'Meeting workspace' })).toBeVisible();
  expect(screen.getByTestId('location')).toHaveTextContent('/client');
  expect(screen.queryByRole('link', { name: 'Downloads' })).not.toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'Windows sharing' })).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Babagan Workspace' })).toHaveAttribute('href', '/client');
  expect(await screen.findByRole('link', { name: 'Sign in' })).toBeVisible();
  expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/v1/account/session', expect.objectContaining({ cache: 'no-store' }));
});

it('keeps the public homepage and downloads available to browser visitors', async () => {
  open('/');
  expect(screen.getByRole('heading', { name: 'Good company. One click away.' })).toBeVisible();
  expect(screen.getByTestId('location')).toHaveTextContent('/');
  expect(screen.getAllByRole('link', { name: 'Downloads' }).length).toBeGreaterThan(0);
  expect(await screen.findAllByText('Not released yet')).toHaveLength(2);
});

it('opens the official downloads in the Windows client even though its home route redirects', async () => {
  bridge.platform = 'windows';
  const installer = '/downloads/clients/windows/0.1.44/BabaganClientSetup-0.1.44.exe';
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => String(input) === '/api/v1/account/session'
    ? Response.json({ account: null })
    : Response.json({ schema: 1, releases: { windows: { available: true, version: '0.1.44', url: installer, sha256: 'a'.repeat(64), bytes: 100 } } })));
  open('/download');
  expect(await screen.findByRole('link', { name: 'Download for Windows' })).toHaveAttribute('href', installer);
  expect(screen.getByTestId('location')).toHaveTextContent('/download');
});

it('does not redirect a native invitation away from its selected meeting', () => {
  bridge.platform = 'windows';
  open('/m/invited-room?from=invitation');
  expect(screen.getByRole('heading', { name: 'Join invited-room' })).toBeVisible();
  expect(screen.getByTestId('location')).toHaveTextContent('/m/invited-room?from=invitation');
  expect(screen.queryByRole('link', { name: 'Downloads' })).not.toBeInTheDocument();
});

it('returns native users to the workspace from the component installation page', () => {
  bridge.platform = 'windows';
  open('/native');
  expect(screen.getByRole('heading', { name: 'Meeting workspace' })).toBeVisible();
  expect(screen.getByTestId('location')).toHaveTextContent('/client');
});
