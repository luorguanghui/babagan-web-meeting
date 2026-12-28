import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiRequestError } from '../api/client.js';
import { HostMenu } from './host-menu.js';
import { LanguageProvider } from '../i18n/i18n.js';

afterEach(cleanup);

it('restores an idle share grant when the host rejoins and keeps it visible across starts and stops', async () => {
  const revoke = vi.fn(async () => {});
  const props = {
    authorized: true, authorizeHost: async () => {}, onGrantShare: vi.fn(),
    onRevokeShare: revoke, onKick: vi.fn(), onEndMeeting: vi.fn(),
    participants: [
      { identity: 'a', name: 'Ada', isSharing: false, canShareScreen: true },
      { identity: 'b', name: 'Bob', isSharing: false, canShareScreen: false }
    ]
  };
  const view = render(<HostMenu {...props} />);
  expect(screen.getByRole('button', { name: 'Revoke screen sharing from Ada' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Grant screen sharing to Bob' })).toBeDisabled();
  view.rerender(<HostMenu {...props} participants={props.participants.map(p => ({ ...p, isSharing: p.identity === 'a' }))} />);
  view.rerender(<HostMenu {...props} />);
  await userEvent.click(screen.getByRole('button', { name: 'Revoke screen sharing from Ada' }));
  expect(revoke).toHaveBeenCalledOnce();
});

function hostControls() {
  return {
    authorized: true, authorizeHost: async () => {}, onGrantShare: vi.fn(),
    onRevokeShare: vi.fn(), onKick: vi.fn(), onEndMeeting: vi.fn(),
    onTransferHost: vi.fn<(identity: string) => Promise<void>>().mockResolvedValue(undefined),
    participants: [
      { identity: 'self', name: 'Ada', isSharing: false, isLocal: true },
      { identity: 'ben', name: 'Ben', isSharing: true, isLocal: false },
      { identity: 'lin', name: 'Lin', isSharing: false, isLocal: false }
    ]
  };
}

it.each(['before', 'after'])('unlocks the other switches if the grantee leaves %s the response without a permission event', async timing => {
  const props = hostControls();
  const participants = props.participants.map(p => ({ ...p, isSharing: false, canShareScreen: false }));
  let finish!: () => void;
  props.onGrantShare.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const view = render(<HostMenu {...props} participants={participants} />);
  await userEvent.click(screen.getByRole('button', { name: 'Grant screen sharing to Ben' }));
  if (timing === 'after') {
    await act(async () => finish());
    expect(screen.getByRole('button', { name: 'Grant screen sharing to Lin' })).toBeDisabled();
  }
  view.rerender(<HostMenu {...props} participants={participants.filter(p => p.identity !== 'ben')} />);
  if (timing === 'before') await act(async () => finish());
  const next = screen.getByRole('button', { name: 'Grant screen sharing to Lin' });
  expect(next).toBeEnabled();
  await userEvent.click(next);
  expect(screen.getByRole('button', { name: 'Revoke screen sharing from Lin', pressed: true })).toBeEnabled();
});

it('ignores a departed member’s late grant response after the host has granted someone else', async () => {
  const props = hostControls();
  const participants = props.participants.map(p => ({ ...p, isSharing: false }));
  let finish!: () => void;
  props.onGrantShare.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const view = render(<HostMenu {...props} participants={participants} />);
  await userEvent.click(screen.getByRole('button', { name: 'Grant screen sharing to Ben' }));
  expect(screen.getByRole('button', { name: 'Grant screen sharing to Lin' })).toBeDisabled();
  view.rerender(<HostMenu {...props} participants={participants.filter(p => p.identity !== 'ben')} />);
  await userEvent.click(screen.getByRole('button', { name: 'Grant screen sharing to Lin' }));
  await act(async () => finish());
  expect(screen.getByRole('button', { name: 'Revoke screen sharing from Lin', pressed: true })).toBeEnabled();
});

it('explains a failed media check and lets the host retry the grant', async () => {
  const props = hostControls();
  props.onGrantShare.mockRejectedValueOnce(new ApiRequestError('internal', 503, {
    error: { code: 'MEDIA_SERVICE_UNAVAILABLE', message: 'internal', correlationId: 'id' }
  }));
  render(<HostMenu {...props} participants={props.participants.filter(p => !p.isSharing)} />);
  const grant = screen.getByRole('button', { name: 'Grant screen sharing to Lin' });
  await userEvent.click(grant);
  expect(screen.getByRole('alert')).toHaveTextContent(/media service/i);
  await userEvent.click(grant);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('button', { name: 'Revoke screen sharing from Lin' })).toBeEnabled();
});

it('explains a conflicting grant even if the current holder has not started sharing', async () => {
  const props = hostControls();
  props.onGrantShare.mockRejectedValueOnce(new ApiRequestError('internal', 409, {
    error: { code: 'SHARE_ALREADY_ACTIVE', message: 'internal', correlationId: 'id' }
  }));
  render(<LanguageProvider initialLocale="zh-CN"><HostMenu {...props} participants={props.participants.filter(p => !p.isSharing)} /></LanguageProvider>);
  await userEvent.click(screen.getByRole('button', { name: '允许 Lin 共享屏幕' }));
  expect(screen.getByRole('alert')).toHaveTextContent('撤销');
});

it('presents one labelled action row per member, including the host’s own sharing switch without self-removal', async () => {
  const props = hostControls();
  render(<HostMenu {...props} />);
  const list = screen.getByRole('list', { name: 'Host participant controls' });
  const [self, ben, lin] = within(list).getAllByRole('listitem');
  expect(within(self).queryByRole('button', { name: 'Kick Ada' })).toBeNull();
  expect(within(self).getByRole('button', { name: 'Grant screen sharing to Ada' })).toBeDisabled();
  const revoke = within(ben).getByRole('button', { name: 'Revoke screen sharing from Ben', pressed: true });
  expect(revoke).toHaveAttribute('title', 'Revoke screen sharing from Ben');
  expect(within(ben).getByRole('button', { name: 'Transfer host to Ben' })).toHaveAttribute('title', 'Transfer host to Ben');
  expect(within(lin).getByRole('button', { name: 'Kick Lin' })).toHaveAttribute('title', 'Kick Lin');
  await userEvent.click(revoke);
  await userEvent.click(within(self).getByRole('button', { name: 'Grant screen sharing to Ada', pressed: false }));
  expect(props.onGrantShare).toHaveBeenCalledExactlyOnceWith('self');
  expect(within(self).getByRole('button', { name: 'Revoke screen sharing from Ada', pressed: true })).toBeEnabled();
  expect(within(lin).getByRole('button', { name: 'Grant screen sharing to Lin' })).toBeDisabled();
});

it('forgets an unconfirmed handoff when meeting management is closed', async () => {
  const props = hostControls();
  render(<details open><summary>Meeting management</summary><HostMenu {...props} /></details>);
  await userEvent.click(screen.getByRole('button', { name: 'Transfer host to Ben' }));
  const summary = screen.getByText('Meeting management');
  await userEvent.click(summary);
  await userEvent.click(summary);
  expect(screen.queryByRole('button', { name: 'Confirm transfer' })).toBeNull();
  expect(props.onTransferHost).not.toHaveBeenCalled();
});

it('distinguishes the host, microphone state, live sharing and an idle sharing grant in the management list', () => {
  const props = hostControls();
  const participants = props.participants.map(p => ({ ...p, microphoneEnabled: p.identity === 'ben', canShareScreen: p.identity === 'ben' }));
  const view = render(<HostMenu {...props} participants={participants} />);
  const [self, ben, lin] = screen.getAllByRole('listitem');
  expect(within(self).getByText('Host')).toBeVisible();
  expect(within(ben).getByTitle('Sharing screen')).toBeVisible();
  expect(within(ben).getByRole('img', { name: 'Microphone is on.' })).toBeVisible();
  expect(within(lin).getByRole('img', { name: 'Microphone is muted.' })).toBeVisible();
  view.rerender(<HostMenu {...props} participants={participants.map(p => ({ ...p, isSharing: false }))} />);
  expect(within(ben).queryByTitle('Sharing screen')).toBeNull();
  expect(within(ben).getByRole('button', { name: 'Revoke screen sharing from Ben', pressed: true })).toBeEnabled();
});

it('offers transfer only to other members and lets the host cancel safely by keyboard', async () => {
  const props = hostControls();
  const user = userEvent.setup();
  render(<HostMenu {...props} />);
  expect(screen.queryByRole('button', { name: 'Transfer host to Ada' })).toBeNull();
  const trigger = screen.getByRole('button', { name: 'Transfer host to Ben' });
  await user.click(trigger);
  expect(screen.getByRole('group', { name: 'Make Ben the host?' })).toHaveTextContent(/lose host controls/);
  expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('button', { name: 'Confirm transfer' })).toBeNull();
  expect(trigger).toHaveFocus();
  expect(props.onTransferHost).not.toHaveBeenCalled();
});

it('keeps the target by identity through a reorder and blocks duplicate or conflicting actions in flight', async () => {
  const props = hostControls();
  const user = userEvent.setup();
  let finish!: () => void;
  props.onTransferHost.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
  const { rerender } = render(<HostMenu {...props} />);
  await user.click(screen.getByRole('button', { name: 'Transfer host to Ben' }));
  rerender(<HostMenu {...props} participants={[...props.participants].reverse()} />);
  await user.dblClick(screen.getByRole('button', { name: 'Confirm transfer' }));
  expect(props.onTransferHost).toHaveBeenCalledExactlyOnceWith('ben');
  expect(screen.getByRole('button', { name: 'Transfer host to Lin' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'End meeting' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Kick Lin' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Revoke screen sharing from Ben' })).toBeDisabled();
  await act(async () => finish());
  expect(screen.queryByRole('group', { name: 'Make Ben the host?' })).toBeNull();
  expect(props.onRevokeShare).not.toHaveBeenCalled();
});

it('cancels a stale confirmation when the target leaves or host authorization changes', async () => {
  const props = hostControls();
  const { rerender } = render(<HostMenu {...props} />);
  await userEvent.click(screen.getByRole('button', { name: 'Transfer host to Ben' }));
  rerender(<HostMenu {...props} participants={props.participants.filter(member => member.identity !== 'ben')} />);
  rerender(<HostMenu {...props} />);
  expect(screen.queryByRole('button', { name: 'Confirm transfer' })).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Transfer host to Lin' }));
  rerender(<HostMenu {...props} authorized={false} />);
  expect(screen.queryByRole('button', { name: /Transfer host/ })).toBeNull();
  rerender(<HostMenu {...props} />);
  expect(screen.queryByRole('button', { name: 'Confirm transfer' })).toBeNull();
  expect(props.onTransferHost).not.toHaveBeenCalled();
});

it('shows a local retryable failure and preserves the existing host controls', async () => {
  const props = hostControls();
  props.onTransferHost.mockRejectedValueOnce(new Error('Request failed'));
  render(<LanguageProvider initialLocale="zh-CN"><HostMenu {...props} /></LanguageProvider>);
  await userEvent.click(screen.getByRole('button', { name: '将主持人转交给 Lin' }));
  expect(screen.getByRole('group', { name: '将主持人转交给 Lin？' })).toHaveTextContent('你将失去主持人权限');
  await userEvent.click(screen.getByRole('button', { name: '确认转交' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('转交');
  expect(screen.getByRole('button', { name: '取消' })).toHaveFocus();
  await userEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('button', { name: '结束会议' })).toBeEnabled();
});

it('explains an unavailable target without leaking server messages', async () => {
  const props = hostControls();
  props.onTransferHost.mockRejectedValueOnce(new ApiRequestError('server failure', 409, {
    error: { code: 'HOST_TRANSFER_UNAVAILABLE', message: 'server failure', correlationId: 'id' }
  }));
  render(<HostMenu {...props} />);
  await userEvent.click(screen.getByRole('button', { name: 'Transfer host to Ben' }));
  await userEvent.click(screen.getByRole('button', { name: 'Confirm transfer' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/another participant/);
});

it('dismisses the prompt on Android Back and leaves the underlying participants panel open', async () => {
  const props = hostControls();
  render(<HostMenu {...props} />);
  const trigger = screen.getByRole('button', { name: 'Transfer host to Lin' });
  await userEvent.click(trigger);
  const back = new Event('babagan:back', { cancelable: true });
  act(() => { window.dispatchEvent(back); });
  expect(back.defaultPrevented).toBe(true);
  expect(trigger).toHaveFocus();
  expect(screen.queryByRole('button', { name: 'Confirm transfer' })).toBeNull();
  expect(props.onTransferHost).not.toHaveBeenCalled();
});

it('does not intercept Android Back after switching from the roster to chat', async () => {
  const props = hostControls();
  const { rerender } = render(<aside><HostMenu {...props} /></aside>);
  await userEvent.click(screen.getByRole('button', { name: 'Transfer host to Lin' }));
  rerender(<aside hidden><HostMenu {...props} /></aside>);
  const back = new Event('babagan:back', { cancelable: true });
  act(() => { window.dispatchEvent(back); });
  expect(back.defaultPrevented).toBe(false);
});
