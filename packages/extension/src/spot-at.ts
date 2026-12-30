/**
 * Where the label is on the video, once it was dragged. It is kept as a part of the room there
 * is, so it stays on the video in fullscreen and beside a longer or shorter word.
 */
export interface Spot {
  /** 0 at the left and the top, 1 at the right and the bottom. */
  x: number;
  y: number;
}

/** The side of the video it hangs on and how far from that: its menu opens away from it. */
export interface Hangs {
  right: boolean;
  up: boolean;
  x: number;
  y: number;
}

const within = (n: number, max: number) => Math.min(Math.max(n, 0), Math.max(max, 0));

/** `at` is its left upper corner. */
export function spotAt(at: Spot, room: { width: number; height: number }): Spot {
  const part = (n: number, all: number) => (all > 0 ? within(n / all, 1) : 0);
  return { x: part(at.x, room.width), y: part(at.y, room.height) };
}

/** `room` is what is left beside the label, `menu` how wide that is and `width` all there is. */
export function hangs(
  spot: Spot,
  room: { width: number; height: number },
  menu: number,
  width: number,
): Hangs {
  const right = spot.x > 0.5;
  const up = spot.y > 0.5;
  const x = within((right ? 1 - spot.x : spot.x) * room.width, room.width);
  return {
    right,
    up,
    // On a small video the menu would not fit beside it.
    x: menu ? within(x, width - menu) : x,
    y: within((up ? 1 - spot.y : spot.y) * room.height, room.height),
  };
}
