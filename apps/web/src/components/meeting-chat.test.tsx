import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { CHAT_TTL_MS } from '@meeting/contracts';
import { ChatText, MeetingChat } from './meeting-chat.js';

const props = { slug: 'test-room', identity: 'p1', open: true, revision: 0, onClose: vi.fn(), signaling: true };
const message = { id: '11111111-2222-3333-4444-555555555555', sender: 'p2', name: 'Ada', text: 'News', sentAt: 100 };
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('renders ordinary text literally and only links HTTP(S) destinations without credentials', () => {
  const { container } = render(<ChatText text={'<img src=x> https://example.org/a?b=1。www.example.net! http://127.0.0.1:8080/test javascript:alert(1) https://me:secret@example.org'} />);
  expect(container.querySelector('img')).toBeNull();
  expect(screen.getAllByRole('link').map(link => link.getAttribute('href'))).toEqual([
    'https://example.org/a?b=1', 'https://www.example.net/', 'http://127.0.0.1:8080/test'
  ]);
  for (const link of screen.getAllByRole('link')) {
    expect(link).toHaveAttribute('target', '_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
  }
});

it('respects Chinese composition and multiline input, keeps a failed draft and clears it after acknowledgement', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ now: 100, messages: [] }))
    .mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockResolvedValueOnce(Response.json({ ...message, sender: 'p1' }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ now: 101, messages: [{ ...message, sender: 'p1' }] }));
  vi.stubGlobal('fetch', fetch);
  render(<MeetingChat {...props} />);
  await screen.findByText('Start the conversation');
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: 'News' } });
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
  expect(fetch).toHaveBeenCalledOnce();
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(await screen.findByRole('alert')).toHaveTextContent('Sending too fast');
  expect(input).toHaveValue('News');
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(input).toHaveValue(''));
  expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({ participantIdentity: 'p1', text: 'News' });
  expect(screen.getAllByText('News')).toHaveLength(1);
});

it('ignores stale history, removes expired messages and avoids polling a healthy signaling connection', async () => {
  vi.useFakeTimers();
  let respond!: (response: Response) => void;
  const fetch = vi.fn().mockReturnValueOnce(new Promise<Response>(resolve => { respond = resolve; }))
    .mockResolvedValueOnce(Response.json({ now: 100, messages: [message] }));
  vi.stubGlobal('fetch', fetch);
  const view = render(<MeetingChat {...props} />);
  await act(async () => view.rerender(<MeetingChat {...props} revision={1} />));
  await act(async () => respond(Response.json({ now: 101, messages: [] })));
  expect(screen.getByText('News')).toBeVisible();
  await act(async () => vi.advanceTimersByTimeAsync(CHAT_TTL_MS));
  expect(screen.queryByText('News')).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('recovers missed updates only while the chat is visible without signaling', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(async () => Response.json({ now: 100, messages: [message] }));
  vi.stubGlobal('fetch', fetch);
  const view = render(<MeetingChat {...props} signaling={false} />);
  await act(async () => vi.advanceTimersByTimeAsync(15000));
  expect(fetch).toHaveBeenCalledTimes(2);
  view.rerender(<MeetingChat {...props} open={false} signaling={false} />);
  await act(async () => vi.advanceTimersByTimeAsync(15000));
  expect(fetch).toHaveBeenCalledTimes(2);
});
