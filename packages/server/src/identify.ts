/** Identify: which film or episode a file is, from what is said in it first. */
import { createClient, parseVtt, type SpeechCue, type SpeechMatch, toVtt } from '@subtitledb/core';
import { type Cue, goesOn, IDENTIFY_WORDS, toAsk, wordCount } from '@subtitledb/subbot/server';
import { type Deps, HERE } from './engine.js';
import { type Hearing, Writer } from './lines.js';
import type { Identified, IdentifyOptions } from './types.js';

/** As on a page, and once more: nobody waits for a subtitle here. */
const WORDS = [...IDENTIFY_WORDS, 240];
/** The least there is a point in asking with. */
const FEW = 12;
/** The most of a film that is listened to, in seconds. */
const OPENING = 900;

const NOTHING: Identified = {
  status: 'unknown',
  imdbId: null,
  tmdbId: null,
  title: null,
  year: null,
  season: null,
  episode: null,
  lang: null,
  heard: 0,
};

/** A file that begins as the film does. */
interface Likely {
  match: SpeechMatch;
  asked: SpeechCue[];
  /** Its lines, on the film's time. */
  file: SpeechCue[];
  found: Partial<Identified>;
}

const keyOf = ({ imdb_id, season, episode }: SpeechMatch) => `${imdb_id}:${season}:${episode}`;

export async function identify(
  media: string,
  options: IdentifyOptions = {},
  deps: Deps = HERE,
): Promise<Identified> {
  const { signal, key = process.env.SUBTITLEDB_KEY } = options;
  try {
    return await Writer.run(media, options, deps, (writer) => nameOf(writer, { key, signal }));
  } catch (e) {
    signal?.throwIfAborted();
    return { ...NOTHING, status: 'failed', error: e instanceof Error ? e : new Error(String(e)) };
  }
}

export async function nameOf(
  writer: Hearing,
  { key, signal }: Pick<IdentifyOptions, 'key' | 'signal'> = {},
): Promise<Identified> {
  const api = createClient({ client: 'server', key });
  const cues: Cue[] = [];
  const wrong = new Set<string>();
  let likely: Likely | null = null;
  let questions = 0;
  let heard = 0;

  /** Asks SubtitleDB which of its files begins like this. */
  const ask = async (lang: string): Promise<Likely | null> => {
    const asked = toAsk(cues);
    const { match } = await api.identifySpeech({ lang, cues: asked }, { signal });
    if (!match || wrong.has(keyOf(match))) return null;
    // By the code in its download_url, as the other packages do.
    const file = match.download_url ?? match.sub_id;
    const { title, subtitle } = await api.bySubid(file, { limit: 1, signal });
    if (!subtitle) return null;
    const { text, format } = await api.fetchSubtitleText(subtitle, { signal });
    const inSeries = match.season > 0 || match.episode > 0;
    return {
      match,
      asked,
      file: parseVtt(toVtt(text, format)).map((c) => ({
        start_ms: c.start + match.shift_ms,
        text: c.text,
      })),
      found: {
        imdbId: title.imdb,
        tmdbId: title.tmdb_id,
        title: title.name || null,
        year: title.year,
        season: inSeries ? match.season : null,
        episode: inSeries ? match.episode : null,
      },
    };
  };

  /** Whether it is known: a file begins as the film does, and goes on as it does. */
  const known = async (lang: string | null, need: number): Promise<boolean> => {
    if (!likely && lang && wordCount(cues) >= need) {
      questions++;
      likely = await ask(lang);
    }
    if (!likely) return false;
    const right = goesOn(likely.file, likely.asked, cues);
    if (right !== false) return right === true;
    wrong.add(keyOf(likely.match));
    likely = null;
    return false;
  };

  const answer = (found: boolean): Identified => ({
    ...NOTHING,
    ...(found ? { status: 'found', ...likely?.found } : {}),
    lang: writer.lang,
    heard: Math.round(heard),
  });

  for await (const { window, cues: more } of writer.windows(OPENING)) {
    cues.push(...more);
    heard = window.t1;
    const need = WORDS[questions];
    if (!likely && need === undefined) return answer(false);
    if (await known(writer.language === 'auto' ? null : writer.lang, need ?? 0))
      return answer(true);
  }
  // It ends here, or nobody says much in it.
  return answer(await known(writer.lang, FEW));
}
