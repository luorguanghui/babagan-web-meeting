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
