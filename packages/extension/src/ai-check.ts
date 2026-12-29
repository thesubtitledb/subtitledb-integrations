/** What can be told of a video without SubBot, for content.js, which does not carry it. */

/** It has an address of its own. A blob: one is a player that feeds the video itself. */
export const hasFile = (video: HTMLVideoElement) => /^https?:/i.test(video.currentSrc || video.src);

/** Why this video cannot be listened to, before anything is downloaded, as a message key. */
export function unreadable(video: HTMLVideoElement): string | null {
  // Protected, or live from a camera.
  if (video.mediaKeys || video.srcObject) return 'ai.err.sound';
  const src = video.currentSrc || video.src;
  // None yet: it is waited for.
  return !src || /^(https?|blob):/i.test(src) ? null : 'ai.err.sound';
}
