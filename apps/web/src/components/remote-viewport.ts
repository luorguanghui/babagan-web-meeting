import { remoteScreenBounds, type RemoteScreenBounds } from '../meeting/remote-control-protocol.js';

export type RemoteView = { scale: number; x: number; y: number };
export const fittedView: RemoteView = { scale: 1, x: 0, y: 0 };
export const TOUCH_SLOP = 6;
type Point = { x: number; y: number };

/** The video scales about the centre of its contain box. The input layer stays put. */
export function remoteViewBounds(box: RemoteScreenBounds, width: number, height: number, view = fittedView) {
  const image = remoteScreenBounds(box, width, height);
  if (!image) return;
  return {
    left: image.left + view.x - image.width * (view.scale - 1) / 2,
    top: image.top + view.y - image.height * (view.scale - 1) / 2,
    width: image.width * view.scale, height: image.height * view.scale
  };
}

export function constrainView(view: RemoteView, box: RemoteScreenBounds, image: RemoteScreenBounds): RemoteView {
  if (view.scale <= 1) return fittedView;
  const limit = (value: number, available: number) => {
    const max = Math.max(0, available / 2);
    return Math.max(-max, Math.min(value, max));
  };
  return {
    scale: view.scale,
    x: limit(view.x, image.width * view.scale - box.width),
    y: limit(view.y, image.height * view.scale - box.height)
  };
}

const midpoint = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

/** Once a second finger lands, own both contacts through the last lift. */
export class TwoFingerGesture {
  private readonly contacts = new Map<number, Point>();
  private readonly origin: Map<number, Point>;
  private readonly start: Point;
  private readonly span: number;
  private moved = false;

  constructor(firstId: number, first: Point, secondId: number, second: Point,
    private readonly initial: RemoteView, private readonly box: RemoteScreenBounds,
    private readonly canTap: boolean) {
    this.contacts.set(firstId, first);
    this.contacts.set(secondId, second);
    this.origin = new Map(this.contacts);
    this.start = midpoint(first, second);
    this.span = Math.max(1, distance(first, second));
  }

  get ids() { return this.contacts.keys(); }
  has(id: number) { return this.contacts.has(id); }
  get finished() { return !this.contacts.size; }
  get tapped() { return this.canTap && !this.moved; }
  lift(id: number) { this.contacts.delete(id); }

  move(id: number, next: Point, current: RemoteView): RemoteView | undefined {
    const previous = this.contacts.get(id);
    if (!previous) return;
    if (!this.moved && distance(this.origin.get(id)!, next) < TOUCH_SLOP) return;
    if (this.contacts.size === 1) {
      this.moved = true;
      this.contacts.set(id, next);
      return { ...current, x: current.x + next.x - previous.x, y: current.y + next.y - previous.y };
    }
    this.contacts.set(id, next);
    const [a, b] = [...this.contacts.values()];
    const center = midpoint(a, b), span = distance(a, b);
    this.moved = true;
    const scale = Math.max(1, Math.min(6, this.initial.scale * span / this.span));
    const cx = this.box.left + this.box.width / 2, cy = this.box.top + this.box.height / 2;
    // Pin the source pixel under the original midpoint to the moving midpoint.
    return {
      scale,
      x: center.x - cx - (this.start.x - cx - this.initial.x) * scale / this.initial.scale,
      y: center.y - cy - (this.start.y - cy - this.initial.y) * scale / this.initial.scale
    };
  }
}
