// MediaStream.addTrack/removeTrack do not emit the events that a remote
// WebRTC track change would. Wake the audio-only player on assembled streams.
export const screenTracksChanged = 'babagan-screen-tracks';

export function changeScreenTrack(stream: MediaStream, action: 'addTrack' | 'removeTrack', track: MediaStreamTrack) {
  stream[action](track);
  if (track.kind === 'audio') stream.dispatchEvent?.(new Event(screenTracksChanged));
}
