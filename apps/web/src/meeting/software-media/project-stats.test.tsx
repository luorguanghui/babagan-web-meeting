import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { ProjectMediaSection } from './project-stats.js';
import { emptyStats } from './encoder.js';
afterEach(cleanup);
it('shows project implementation and actual counters without inventing RTP encoder statistics', () => {
  render(<ProjectMediaSection stats={{ ...emptyStats(), width: 1920, height: 1080, rawFrames: 60, encodedFrames: 44, encodedBytes: 1000000, filter: 2 }} />);
  expect(screen.getByText('OpenH264 2.6.0')).toBeTruthy();
  expect(screen.getByText('44')).toBeTruthy();
  expect(screen.getByText('1920 × 1080')).toBeTruthy();
});

it('identifies the native encoder without reporting an unmeasured encode time', () => {
  render(<ProjectMediaSection stats={{ ...emptyStats(), implementation: 'h264_nvenc', width: 1920, height: 1080 }} />);
  expect(screen.getByText('FFmpeg / h264_nvenc')).toBeTruthy();
  expect(screen.queryByText('OpenH264 2.6.0')).toBeNull();
  expect(screen.queryByText('0.00 ms')).toBeNull();
});

it('separates frames submitted by the sender from local viewer counts', () => {
  const stats = { ...emptyStats(), sentFrames: 132, sentFps: 44.5, decodedFrames: 16, viewerReceivedBps: 1_720_000, viewerDecodedFps: 14.6 };
  const { rerender } = render(<ProjectMediaSection stats={stats} />);
  expect(screen.getByText('44.5')).toBeTruthy();
  expect(screen.getByText('132')).toBeTruthy();
  expect(screen.getByText('1.72 Mbps')).toBeTruthy();
  expect(screen.getByText('14.6')).toBeTruthy();
  expect(screen.queryByText('16')).toBeNull();
  rerender(<ProjectMediaSection viewer stats={stats} />);
  expect(screen.queryByText('132')).toBeNull();
  expect(screen.getByText('16')).toBeTruthy();
});
