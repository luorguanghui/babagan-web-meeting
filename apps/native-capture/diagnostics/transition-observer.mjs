// Spatial scalar only. The synthetic window is bright green on a violet background.
// Draws reduced to a single coverage value are never written as pixels to storage.
const cols = 160, rows = 90;
export function greenCoverage(rgb) {
  let amount = 0;
  for (let i = 0; i < rgb.length; i += 4) {
    amount += Math.max(0, Math.min(1, (rgb[i + 1] - Math.max(rgb[i], rgb[i + 2]) - 16) / 115));
  }
  return Math.round(amount * 10000 / (rgb.length / 4));
}
export function i420Coverage(bytes, width, height) {
  const chroma = width * height, plane = chroma / 4, chromaWidth = width / 2;
  let amount = 0;
  for (let row = 0; row < rows; row++) {
    const y = Math.floor((row + 0.5) * height / rows);
    for (let col = 0; col < cols; col++) {
      const x = Math.floor((col + 0.5) * width / cols);
      const p = (y >>> 1) * chromaWidth + (x >>> 1);
      const u = bytes[chroma + p] - 128, v = bytes[chroma + plane + p] - 128;
      // BT.709 limited-range green minus the greater of red and blue; luma cancels out.
      const excess = Math.min(-0.21325*u - 2.3251*v, -2.3256*u - 0.5329*v);
      amount += Math.max(0, Math.min(1, (excess - 16) / 115));
    }
  }
  return Math.round(amount * 10000 / (cols * rows));
}
export function observeTransitionVideo(video, rtp, observePosition = false) {
  const samples = { decoded: [], presented: [] };
  const canvas = globalThis.document.createElement('canvas');
  canvas.width = cols; canvas.height = rows;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = false;
  const draw = ctx.drawImage.bind(ctx);
  let clone, reader;
  const sample = (lane, image, at) => {
    if (image === video && !video.videoWidth) return;
    draw(image, 0, 0, cols, rows);
    const pixels = ctx.getImageData(0, 0, cols, rows).data;
    const values = [Math.round(at * 10) / 10, greenCoverage(pixels)];
    if (observePosition) {
      let weight = 0, total = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        const intensity = Math.max(0, Math.min(1, (pixels[i + 1] - Math.max(pixels[i], pixels[i + 2]) - 16) / 115));
        weight += intensity;
        total += intensity * ((i / 4) % cols);
      }
      values.push(weight ? Math.round(total * 10000 / (weight * cols)) : null);
    }
    samples[lane].push(values);
  };
  return { samples,
    decoded(frame) { if (!rtp) sample('decoded', frame, globalThis.performance.timeOrigin + globalThis.performance.now()); },
    presented(now) { sample('presented', video, globalThis.performance.timeOrigin + now); },
    async attach(stream) {
      if (!rtp || reader) return;
      clone = stream.getVideoTracks()[0].clone();
      reader = new globalThis.MediaStreamTrackProcessor({ track: clone, maxBufferSize: 2 }).readable.getReader();
      while (true) {
        const { done, value } = await reader.read(); if (done) break;
        try { sample('decoded', value, globalThis.performance.timeOrigin + globalThis.performance.now()); } finally { value.close(); }
      }
    },
    stop() { clone?.stop(); void reader?.cancel().catch(() => {}); }
  };
}

export function transitionChange(samples, at) {
  const before = samples.filter(s => s[0] < at).at(-1);
  const after = samples.filter(s => s[0] >= at && s[0] < at + 650);
  const changed = [];
  let previous = before?.[1];
  for (const sample of after) {
    if (previous === undefined || Math.abs(sample[1] - previous) >= 30) {
      changed.push(sample); previous = sample[1];
    }
  }
  const round = n => Math.round(n * 10) / 10;
  const from = before?.[1], to = after.at(-1)?.[1] ?? from;
  const offset = sample => sample ? round(sample[0] - at) : null;
  const longest = frames => frames.length < 2 ? null : round(Math.max(...frames.slice(1).map((sample, i) => sample[0] - frames[i][0])));
  // Restrict motion gaps to the central 10–90% of the area change; a late paint after the window settles is reported separately.
  const progress = s => from === undefined || to === from ? 0 : (s[1] - from) / (to - from);
  const first10 = after.find(s => progress(s) >= 0.1), first90 = after.find(s => progress(s) >= 0.9);
  const motion = first10 && first90 ? changed.filter(s => s[0] >= first10[0] && s[0] <= first90[0]) : [];
  return { frames: after.length, distinctChanges: changed.length, firstMs: offset(changed[0]), lastMs: offset(changed.at(-1)),
    longestGapMs: longest(changed), first10Ms: offset(first10), first90Ms: offset(first90), coreMotionChanges: motion.length,
    coreLongestGapMs: longest(motion), from, to };
}
