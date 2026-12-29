/**
 * Names a film by its first lines: SubBot's small model writes down what is said, and
 * SubtitleDB tells which of its files begins like that. The corpus is indexed by how films
 * begin, so it has to be the opening that is heard.
 */
import { createClient, type IdentifiedText, type SpeechCue } from '@subtitledb/core';
import { identifySpeech } from '@subtitledb/core/speech';
import type { AsrWorker } from '@subtitledb/subbot';
import {
  type Cue,
  cutWindow,
  goesOn,
  IDENTIFY_WORDS,
  LIVE,
  linesFrom,
  optionsFor,
  orEnglish,
  RATE,
  speechIn,
  toAsk,
  wordCount,
} from '@subtitledb/subbot/server';
import { CLIENT } from './api.js';
import { lastSaid, type Written } from './shared.js';
import type { Sound } from './sound.js';

/** The most of a film that is listened to, in seconds. */
export const OPENING = 600;
/** The least words there is a point in asking with, at the end of a short video. */
const FEW = 12;
const WORDS = [...IDENTIFY_WORDS, 240];

export interface Progress extends Written {
  heard: number;
  asked: number;
  tries: number;
  doing: 'hear' | 'ask' | 'check';
}

export interface FindOptions {
  /** Corpus code of what is spoken, or '' to hear it. */
  spoken: string;
  /** The viewer's languages, best first. */
  languages: string[];
  signal: AbortSignal;
  onProgress(p: Progress): void;
}

export type Ears = Pick<
  AsrWorker,
  'listen' | 'transcribe' | 'ears' | 'early' | 'ready' | 'up' | 'hear'
>;

export async function findBySound(
  sound: Sound,
  asr: Ears,
  { spoken, languages, signal, onProgress }: FindOptions,
): Promise<IdentifiedText | null> {
  const client = createClient({ client: CLIENT });
  const cues: Cue[] = [];
  const tongues = new Map<string, number>();
  const clear = new Set<string>();
  const wrong = new Set<string>();
  let lang = spoken;
  let questions = 0;
  let likely: { got: IdentifiedText; asked: SpeechCue[] } | null = null;
  let to = 0;

  const language = () => lang || [...tongues].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  const tell = (doing: Progress['doing']) =>
    onProgress({
      heard: to,
      words: wordCount(cues),
      said: lastSaid(cues),
      language: language(),
      asked: questions,
      tries: WORDS.length,
      doing,
    });

  /** The film, once it is sure. A show's episodes open alike: those have to go on alike too. */
  const known = async (need: number | undefined): Promise<IdentifiedText | null> => {
    const said = language();
    if (!likely && said && need !== undefined && wordCount(cues) >= need) {
      questions++;
      tell('ask');
      const asked = toAsk(cues);
      const deps = { client, languages, signal, budget: () => true };
      const got = await identifySpeech(deps, said, asked);
      if (got && !wrong.has(keyOf(got))) likely = { got, asked };
      tell(likely ? 'check' : 'hear');
    }
    if (!likely) return null;
    const { got, asked } = likely;
    if (!got.identified.season && !got.identified.episode) return got;
    const right = goesOn(got.reference ?? [], asked, cues);
    if (right === false) {
      wrong.add(keyOf(got));
      likely = null;
    }
    return right ? got : null;
  };

  // It is fetched while the one before is written down.
  let next = sound.read(0, LIVE.size);
  for (let at = 0; at < OPENING; ) {
    const heard = await next;
    signal.throwIfAborted();
    // The next part that is there may be far into the film.
    if (!heard || heard.at >= OPENING) break;
    const end = heard.at + heard.pcm.length / RATE;
    // An opening without words is over before the model is in.
    await asr.ears;
    const spans = await asr.listen(heard.pcm, heard.at);
    const w = cutWindow(heard.pcm, heard.at, end, spans, { last: heard.last });
    // Never the same stretch twice.
    at = Math.max(w.t1, heard.at + 1);
    next = heard.last || at >= OPENING ? Promise.resolve(null) : sound.read(at, LIVE.size);
    next.catch(() => {});
    if (w.heard) {
      to = w.heard.at;
      tell(likely ? 'check' : 'hear');
      const how = optionsFor(w.heard, lang || 'auto');
      if (!asr.up) {
        // The half of the model that listens comes first, and English is written before the last
        // words are in.
        asr.hear(w.heard.pcm, w.heard.at, how.audioCtx);
        await (!lang || lang === 'en' ? asr.early : asr.ready);
      }
      const { pcm, at: from } = w.heard;
      const write = (o: typeof how) => asr.transcribe(pcm, from, w.t1, o);
      const first = await write(how);
      const r = lang
        ? first
        : await orEnglish(first, speechIn(w.heard), clear, () => write({ ...how, language: 'en' }));
      signal.throwIfAborted();
      const lines = linesFrom(r, w.heard, w.t1, 'live').cues;
      cues.push(...lines);
      if (!lang && lines.length) {
        const n = (tongues.get(r.lang) ?? 0) + 1;
        tongues.set(r.lang, n);
        if (n > 1) lang = r.lang;
      }
    }
    to = at;
    tell(likely ? 'check' : 'hear');
    if (!likely && questions >= WORDS.length) return null;
    const got = await known(WORDS[questions]);
    signal.throwIfAborted();
    if (got) return got;
    if (heard.last) break;
  }
  return known(FEW);
}

const keyOf = ({ identified: i }: IdentifiedText) => `${i.imdb_id}:${i.season}:${i.episode}`;
