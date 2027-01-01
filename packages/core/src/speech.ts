/**
 * From words SubBot heard to a subtitle file from the corpus, lined up.
 *
 * The API names the file in the spoken language that holds those words and the shift
 * that puts it on the video (POST /v1/by-cues). When the viewer reads another
 * language, that language's file of the same title is lined up against the spoken one
 * by cue times ({@link lineUp}) and shown instead. Either way the viewer gets a file a
 * person wrote, on time, in place of the transcription.
 */
import { lineUp } from './align.js';
import type { SubtitleDbClient } from './client.js';
import { CONVERTIBLE, toVtt } from './convert.js';
import { languageFamily } from './languages.js';
import type { Identified, IdentifiedText } from './transcribe.js';
import { type Cue, parseVtt, serialize, shift } from './transform.js';
import type { BundleSubtitle, CueMatch, CueMatchResponse, CueTitle, SpeechCue } from './types.js';

export interface SpeechDeps {
  client: SubtitleDbClient;
  /** The viewer's languages, best first. Empty: show the spoken language. */
  languages: readonly string[];
  /** Charges the session's request budget; false means spent. */
  budget: (n: number) => boolean;
  signal: AbortSignal;
  /** To take answers from fewer matching word trigrams than the API is sure with. */
  early?: {
    hits: number;
    /** Whether to take this one. The caller checks the words of the file after. */
    sure(title: CueTitle, confidence: number): boolean;
    /** Only the show is known so far: more than one of its episodes fits. */
    show?(title: CueTitle): void;
    /** These fit alike, and are not of one show. */
    close?(titles: CueTitle[]): void;
  };
}

async function cuesOf(d: SpeechDeps, sub: BundleSubtitle | CueMatch): Promise<Cue[] | null> {
  if (!CONVERTIBLE.has(sub.format.toLowerCase()) || !d.budget(1)) return null;
  const got = await d.client.fetchSubtitleText(sub, { signal: d.signal });
  const cues = parseVtt(toVtt(got.text, got.format));
  return cues.length ? cues : null;
}

/** The show, when that is all an answer tells. An API from before 2027 only lists its episodes. */
export function showOf({ title, subtitles, candidates = [] }: CueMatchResponse): CueTitle | null {
  if (title) return subtitles.length || title.media_type !== 'tv' ? null : title;
  const [first] = candidates;
  if (!first?.episode || candidates.some((c) => c.imdb !== first.imdb)) return null;
  const { season: _, episode: __, ...show } = first;
  return show;
}

/** The spoken-language file the API matched, for its number. */
async function matched(
  d: SpeechDeps,
  { download_url: id }: CueMatch,
): Promise<BundleSubtitle | null> {
  if (!d.budget(1)) return null;
  const bundle = await d.client.bySubid(id, { limit: 1, signal: d.signal });
  return bundle.subtitle ?? null;
}

/** The first file of the same title, season and episode in the viewer's language. */
async function inLanguage(
  d: SpeechDeps,
  m: { imdb_id: string; season: number; episode: number },
  want: string,
): Promise<BundleSubtitle | null> {
  if (!d.budget(1)) return null;
  const drill = m.season || m.episode ? { season: m.season, episode: m.episode } : {};
  const bundle = await d.client.byImdb(m.imdb_id, {
    ...drill,
    languages: [want],
    limit: 10,
    signal: d.signal,
  });
  const fam = languageFamily(want);
  return (
    bundle.subtitles.items.find(
      (s) => languageFamily(s.language) === fam && CONVERTIBLE.has(s.format.toLowerCase()),
    ) ?? null
  );
}

/**
 * Ask the API which file holds `cues`, fetch it, shift it, and, when the viewer reads
 * another language, swap in that language's file lined up against it. Null when there
 * is no match or the spoken file cannot be read. Errors are the caller's to report.
 */
export async function identifySpeech(
  d: SpeechDeps,
  lang: string,
  cues: SpeechCue[],
): Promise<IdentifiedText | null> {
  if (!d.budget(1)) return null;
  const answer = await d.client.byCues(
    { lang, cues, ...(d.early ? { min_hits: d.early.hits } : {}) },
    { signal: d.signal },
  );
  const { title, subtitles, confidence } = answer;
  const show = showOf(answer);
  if (show) d.early?.show?.(show);
  else if (!title && answer.candidates?.length) d.early?.close?.(answer.candidates);
  const best = subtitles[0];
  if (!title || !best) return null;
  if (d.early && !d.early.sure(title, confidence ?? 1)) return null;
  const m = { imdb_id: title.imdb, season: title.season ?? 0, episode: title.episode ?? 0 };
  const anyOf = title.media_type === 'tv' && !m.season && !m.episode;
  const want = d.languages[0];
  // Asked for beside the other two, as nothing in them is needed for it.
  const theirs =
    want && !anyOf && languageFamily(want) !== languageFamily(best.language)
      ? inLanguage(d, m, want).then(async (sub) => {
          const cues = sub && (await cuesOf(d, sub));
          return cues ? { sub, cues } : null;
        })
      : null;
  theirs?.catch(() => {});
  const [spokenSub, spoken] = await Promise.all([matched(d, best), cuesOf(d, best)]);
  if (!spokenSub || !spoken) return null;

  const ref = shift(spoken, best.shift_ms);
  const base: Identified = {
    ...m,
    ...(anyOf ? { show: true as const } : {}),
    name: title.name,
    sub_id: spokenSub.id,
    lang: best.language,
    shift_ms: best.shift_ms,
    matched_sub_id: spokenSub.id,
  };
  const reference = ref.map((c) => ({ start_ms: c.start, text: c.text }));
  const other = await theirs;
  const fit = other && lineUp(ref, other.cues);
  if (fit) {
    const { sub, cues: lines } = other;
    return {
      text: serialize(shift(lines, fit.ms)),
      format: 'vtt',
      identified: { ...base, sub_id: sub.id, lang: sub.language, shift_ms: fit.ms },
      reference,
    };
  }
  return { text: serialize(ref), format: 'vtt', identified: base, reference };
}
