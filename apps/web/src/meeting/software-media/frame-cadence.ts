export { FrameCadence } from '@meeting/contracts';

const nativePlaybackStreams = new WeakSet<MediaProvider>();

export function markNativePlaybackStream(stream: MediaStream): void {
  nativePlaybackStreams.add(stream);
}

export function isNativePlaybackStream(source: MediaProvider | null | undefined): source is MediaStream {
  return !!source && nativePlaybackStreams.has(source);
}
