/**
 * The lines are dragged out of the way of something, and pressed twice they are back. How far is
 * kept as a part of the video, so it is the same place in fullscreen.
 */
export interface Lift {
  x: number;
  y: number;
}

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Pixels before a press is a drag, and how long a second press may take. */
const DRAG = 4;
const TWICE_MS = 260;

/** `by`, or as much of it as leaves `lines` on the `video`. */
export function kept(by: Lift, lines: Box, video: Box): Lift {
  const wide = video.right - video.left;
  const high = video.bottom - video.top;
  const some = (n: number, lo: number, hi: number) =>
    Math.min(Math.max(n, Math.min(lo, 0)), Math.max(hi, 0));
  return {
    x: some(by.x * wide, video.left - lines.left, video.right - lines.right),
    y: some(by.y * high, video.top - lines.top, video.bottom - lines.bottom),
  };
}

export class Lifted {
  /** What it is drawn with now, in pixels. */
  private now: Lift = { x: 0, y: 0 };
  private busy = false;

  /** `by` is shared by all videos of the page. */
  constructor(
    private readonly el: HTMLElement,
    private readonly by: Lift,
    private readonly host: HTMLElement,
  ) {
    let press: ReturnType<typeof setTimeout> | undefined;
    let moved = false;
    el.addEventListener('pointerdown', (e) => {
      if (e.button || !e.isPrimary) return;
      moved = false;
      const from = { x: e.clientX, y: e.clientY };
      const was = this.now;
      const move = (m: PointerEvent) => {
        if (m.pointerId !== e.pointerId) return;
        const [x, y] = [m.clientX - from.x, m.clientY - from.y];
        if (!moved && Math.hypot(x, y) < DRAG) return;
        moved = true;
        this.busy = true;
        const v = host.getBoundingClientRect();
        by.x = (was.x + x) / v.width;
        by.y = (was.y + y) / v.height;
        this.place();
        // It is where it is seen, and not further out.
        by.x = this.now.x / v.width;
        by.y = this.now.y / v.height;
      };
      const end = (m: PointerEvent) => {
        if (m.pointerId !== e.pointerId) return;
        this.busy = false;
        for (const [name, fn] of ways) el.removeEventListener(name, fn);
      };
      const ways = [
        ['pointermove', move],
        ['pointerup', end],
        ['pointercancel', end],
      ] as const;
      // The line itself may be over before it is let go.
      el.setPointerCapture(e.pointerId);
      for (const [name, fn] of ways) el.addEventListener(name, fn);
    });
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      clearTimeout(press);
      if (moved || e.detail !== 1) return;
      // A press on the film, which the lines are in the way of.
      const under = document
        .elementsFromPoint(e.clientX, e.clientY)
        .find((x): x is HTMLElement => x !== host && x instanceof HTMLElement);
      press = setTimeout(() => under?.click(), TWICE_MS);
    });
    el.addEventListener('dblclick', () => {
      clearTimeout(press);
      if (moved) return;
      by.x = 0;
      by.y = 0;
      this.place();
    });
  }

  /** Again after other lines are drawn, or the video has another size. */
  place(): void {
    const { by, el, now } = this;
    let to = { x: 0, y: 0 };
    if (by.x || by.y) {
      const lines = [...el.children]
        .filter((c) => c.clientHeight)
        .map((c) => c.getBoundingClientRect());
      // Nothing is said: it stays where it was.
      if (!lines.length) return;
      const all = {
        left: Math.min(...lines.map((l) => l.left)) - now.x,
        top: Math.min(...lines.map((l) => l.top)) - now.y,
        right: Math.max(...lines.map((l) => l.right)) - now.x,
        bottom: Math.max(...lines.map((l) => l.bottom)) - now.y,
      };
      to = kept(by, all, this.host.getBoundingClientRect());
    }
    if (to.x === now.x && to.y === now.y) return;
    this.now = to;
    el.style.transform = to.x || to.y ? `translate(${to.x.toFixed(1)}px,${to.y.toFixed(1)}px)` : '';
  }

  /** While it is dragged. */
  get held(): boolean {
    return this.busy;
  }
}
