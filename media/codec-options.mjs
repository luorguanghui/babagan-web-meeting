export function opusEncoderOptions(sampleFormat) {
  return { time_base: [1, 48000],
    ctx: { sample_fmt: sampleFormat, sample_rate: 48000, channels: 2, channel_layout: 3, bit_rate: 128000 },
    options: { application: 'lowdelay', frame_duration: '20', vbr: 'off' } };
}
