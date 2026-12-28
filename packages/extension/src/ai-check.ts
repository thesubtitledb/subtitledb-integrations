/**
 * Kept apart from ai.ts so content.js can say which videos SubBot can read without
 * carrying SubBot.
 */

/** Why SubBot cannot read this video's audio, before anything is downloaded, as a message key. */
export function unreadable(video: HTMLVideoElement): string | null {
  const src = video.currentSrc || video.src;
  if (!src) return 'ai.why.notStarted';
  // A blob: address is a player feeding the video itself: there is no file.
  return /^https?:/i.test(src) ? null : 'ai.err.sound';
}
