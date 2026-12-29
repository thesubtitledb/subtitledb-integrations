/**
 * What is typed into the search on the video is not for the player, which would pause at a
 * space and jump at a digit. Pages listen from the window down, so this has to be there first:
 * spot.ts calls it before the page runs. The key still types, as only the telling is stopped.
 */
export const HOST = 'tsdb-subtitles';

declare global {
  /** Takes a key pressed in our box. False when it is not for the search. */
  var __tsdbKeys: ((e: KeyboardEvent) => boolean) | undefined;
  var __tsdbKeysOn: boolean | undefined;
}

export function watchKeys(): void {
  if (globalThis.__tsdbKeysOn) return;
  globalThis.__tsdbKeysOn = true;
  for (const type of ['keydown', 'keypress', 'keyup'] as const)
    addEventListener(
      type,
      (e) => {
        const ours = e.composedPath().some((n) => (n as Element).localName === HOST);
        if (ours && globalThis.__tsdbKeys?.(e)) e.stopImmediatePropagation();
      },
      true,
    );
}
