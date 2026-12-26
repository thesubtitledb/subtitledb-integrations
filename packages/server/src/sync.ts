/** Auto sync: a film and a subtitle file in, the file in time with the film out. */
import { readFile as readBytes } from 'node:fs/promises';
import { answer, LIMITS, linesOf, readFile, search } from '@subtitledb/autosync/server';
import { decodeBytes, syncFailed } from '@subtitledb/core';
import { RATE } from '@subtitledb/subbot/server';
import { type Deps, HERE, start } from './engine.js';
import { open, read } from './media.js';
import type { Synced, SyncOptions } from './types.js';

/**
 * Sound costs next to nothing here, and nobody looks at the file before it is written: more of
 * it is heard than on a page, and it has to be surer. Of 613 files with a known answer it was
 * sure of the wrong one for four, and for twelve with the limits of a page.
 */
const PATIENT = {
  ...LIMITS,
  first: 4,
  least: 16,
  most: 80,
  closer: 30,
  sure: 0.99,
  enough: 0.98,
};

/**
 * A file's text. One that is not in UTF-8 or UTF-16 keeps its bytes, each as a character: only
 * its times are changed, and what it is in need not be known for that.
 */
function textOf(bytes: Uint8Array): { text: string; encoding: Synced['encoding'] } {
  const text = decodeBytes(bytes);
  if (!text.includes('\uFFFD')) return { text, encoding: 'utf8' };
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { text, encoding: 'utf8' };
  } catch {
    return { text: Buffer.from(bytes).toString('latin1'), encoding: 'latin1' };
  }
}

/** `subtitle` is a path, an address, or the text itself. */
export async function sync(
  media: string,
  subtitle: string,
  { language, signal }: SyncOptions = {},
  deps: Deps = HERE,
): Promise<Synced> {
  let file = { text: '', format: '' };
  let encoding: Synced['encoding'] = 'utf8';
  let ears: ReturnType<typeof start> | undefined;
  const stop = () => ears?.terminate();
  signal?.addEventListener('abort', stop);
  try {
    signal?.throwIfAborted();
    const isPath = !/[\r\n]|^https?:/i.test(subtitle.trim());
    const given = isPath ? textOf(await readBytes(subtitle)) : { text: subtitle, encoding };
    encoding = given.encoding;
    file = { ...file, text: given.text };
    file = await readFile(isPath ? new Blob([given.text]) : subtitle);
    const lines = linesOf(file);
    const film = await open(media, language, signal);
    if (!film.duration) throw new Error(`${media} does not say how long it is`);
    const listener = start(deps, () => {});
    ears = listener;
    let heard = 0;
    const found = await search(
      lines,
      {
        duration: async () => film.duration,
        hear: async (from, to) => {
          const [pcm] = await Promise.all([read(film, from, to, signal), listener.ears]);
          const seconds = pcm.length / RATE;
          heard += seconds;
          return { from, to: from + seconds, speech: await listener.listen(pcm, from) };
        },
      },
      undefined,
      PATIENT,
    );
    const { by: _, ...result } = answer(file, found, { heard: Math.round(heard) }, PATIENT);
    return { ...result, encoding };
  } catch (e) {
    signal?.throwIfAborted();
    const { by: _, ...result } = syncFailed(file, e);
    return { ...result, encoding };
  } finally {
    signal?.removeEventListener('abort', stop);
    stop();
  }
}
