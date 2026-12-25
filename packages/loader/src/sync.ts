/**
 * Auto sync at the loader surface: one call for a subtitle file of the page's own, and the
 * engine behind the `sync` option and `handle.sync()`.
 */
import type { SubtitleFile, SyncOptions, SyncResult } from '@subtitledb/core';
import { isVideoElement } from '@subtitledb/players/marks';
import { basePath } from './base.js';
import { chunk } from './chunks.js';

/** Filled in by build.mjs. The worker is spawned by its address, not imported. */
declare const __SDB_CHUNKS__: Record<string, string>;

/** Where SubBot's worker and engine are, which auto sync listens with too. */
export function engineUrls(moduleUrl?: string): { workerUrl: string; wasmUrl: string } {
  const base = basePath(moduleUrl);
  return { workerUrl: base + __SDB_CHUNKS__['subbot-worker'], wasmUrl: `${base}subbot.wasm` };
}

/**
 * Puts a subtitle file of the page's own in time with the film: a URL, the text itself, a
 * File, or the `<track>` that shows it, which then gets the moved lines. Answers with the
 * lines as WebVTT and with what was done, or why nothing was. It rejects only for a target
 * with no media element in it, as attach() throws for one, and when the script for it cannot
 * be loaded.
 */
export async function sync(
  target: unknown,
  file: SubtitleFile,
  options: Omit<SyncOptions, 'onSync'> = {},
  moduleUrl?: string,
): Promise<SyncResult> {
  const loading = chunk('autosync', moduleUrl);
  loading.catch(() => {});
  let media = target as HTMLMediaElement;
  if (!isVideoElement(target)) {
    const players = await chunk('players', moduleUrl);
    media = players.mediaOf(target);
  }
  const { syncFile } = await loading;
  return syncFile({ media, player: target, file, config: options }, engineUrls(moduleUrl));
}
