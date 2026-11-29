// A fixed grayscale text patch stays in the same pixels while the surrounding desktop scrolls.
export const qualityPanel = { x: 16, y: 16, w: 368, h: 124 };
const { x, y, w, h } = qualityPanel;
const text = [
  'Module 013  Viewport capture 1920 x 1080',
  'Latency 14.25 ms     AQ 0     Ready',
  'abcdefghijklmnopqrstuvwxyz  016789',
  'DATA LINK     77510  /  83892  /  1.004',
  'Compare lines and small text on each frame'
];
export const qualityPanelFilter = [
  `drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=white:t=fill`,
  ...text.map((line, row) =>
    `drawtext=fontfile=/Windows/Fonts/consola.ttf:text='${line}':x=${x + 8}:y=${y + 9 + 21 * row}:fontsize=${row % 2 ? 13 : 15}:fontcolor=black`)
].join(',');

export function samplePanel(frame, stride) {
  const result = new Uint8Array(w * h);
  for (let row = 0; row < h; row++) {
    const start = (y + row) * stride + x;
    result.set(frame.subarray(start, start + w), row * w);
  }
  return result;
}
