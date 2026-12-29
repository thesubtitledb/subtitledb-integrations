/**
 * Client side conversion to WebVTT.
 *
 * Almost every subtitle is stored as SRT or ASS, and a player whose subtitle support
 * is a bare `<track src>` reads only WebVTT. The API serves files as stored, so the
 * conversion happens here, and only when a track is selected.
 *
 * Deliberately small: this is a format shim, not a subtitle engine. It carries cue
 * timing and text, keeps the inline tags WebVTT shares with SubRip, drops the styling
 * markup it cannot express, and replaces every other <. A player that renders ASS
 * properly should keep taking the ASS and never call this.
 */

import { SubtitleDbError } from './errors.js';

/** Formats this module can turn into WebVTT. */
export const CONVERTIBLE = new Set(['srt', 'vtt', 'ass', 'ssa']);

/** Thrown when input does not parse. Callers treat it as "this track did not load". */
export class ConvertError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConvertError';
  }
}

function stripBom(s: string): string {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

function normaliseNewlines(s: string): string {
  return stripBom(s).replace(/\r\n?/g, '\n');
}

/**
 * What may stay of a cue's markup. A subtitle is third party text, and there are caption
 * renderers that decode a cue and put it into the page as HTML. So the tags of WebVTT stay,
 * rebuilt with nothing in them but a class or a name, and every other < becomes ‹, which
 * starts a tag in no parser however often the text is decoded. A > ends nothing then, and
 * stays: ">> JOHN:" is how many files mark a speaker.
 */
const TAG = /^(\/?)(v|c|lang|b|i|u|ruby|rt)((?:\.[^\s.]*)*)(?:\s([\s\S]*))?$/i;

/** <00:00:01.000>, the moment the next words light up. */
const TIME_TAG = /^(?:\d{2,4}:)?[0-5]\d:[0-5]\d\.\d{3}$/;

/** <font color> is everywhere in the SubRip corpus: the tag goes, the words stay. */
const FONT_TAG = /<\/?font(?:\s[^<>]*)?>/gi;

/** References to ASCII characters, in every form a browser reads: the ";" may be missing. */
const REF =
  /&(?:#0*([1-9]\d{0,2})(?!\d)|#x0*([1-9a-f][\da-f]?)(?![\da-f])|(amp|lt|quot|(?:apos|num|semi|nvlt|tab|newline)(?=;)));?/gi;

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '‹',
  quot: '"',
  apos: "'",
  num: '#',
  semi: ';',
  nvlt: '‹',
  tab: ' ',
  newline: ' ',
};

/** One round of what a browser does, with ‹ for <. Others stay references. */
function decodeRefs(s: string): string {
  return s.replace(REF, (whole, dec?: string, hex?: string, name?: string) => {
    if (name) return NAMED[name.toLowerCase()] as string;
    const n = dec ? Number(dec) : Number.parseInt(hex as string, 16);
    if (n > 127) return whole;
    if (n === 60) return '‹';
    return n < 32 ? ' ' : String.fromCharCode(n);
  });
}

/** No reference left that is a <, or becomes one when it is decoded more than once. */
function plainRefs(s: string): string {
  if (!s.includes('&')) return s;
  const out = s.replace(REF, (whole) => (decodeRefs(whole) === '‹' ? '‹' : whole));
  let now = out;
  let next = decodeRefs(now);
  for (let i = 0; i < 6 && next !== now; i++) {
    now = next;
    next = decodeRefs(now);
  }
  if (next !== now) return now.replaceAll('&', '');
  // A decoded text only when another < came out of it: the file's own references stay.
  return now.split('‹').length === out.split('‹').length ? out : now;
}

/** Letters, digits and what joins them. A dash only inside a word, so no tag ends in "-->". */
function plainName(s: string): string {
  return s
    .replace(/['’]/g, '’')
    .replace(/[^\p{L}\p{M}\p{N}._’-]+/gu, ' ')
    .replace(/-(?![\p{L}\p{N}])/gu, '')
    .trim();
}

function plainTag(inner: string): string {
  if (TIME_TAG.test(inner)) return `<${inner}>`;
  const m = TAG.exec(inner);
  if (!m) return `‹${inner}>`;
  const tag = (m[2] as string).toLowerCase();
  if (m[1]) return `</${tag}>`;
  const cls = plainName(m[3] as string).replace(/[ ’]/g, '');
  const name = tag === 'v' || tag === 'lang' ? plainName(m[4] ?? '') : '';
  return `<${tag}${cls}${name ? ` ${name}` : ''}>`;
}

/**
 * A renderer that takes tags, override blocks or control characters out leaves a reference where
 * one stood in it: "&<b></b>lt;". Then the text goes without them.
 */
function plainSeams(s: string): string {
  if (!s.includes('&')) return s;
  const bare = stripAssOverrides(s.replace(/<[^<>]*>/g, '').replace(/[^\P{Cc}\n]/gu, ''));
  const plain = plainRefs(bare);
  return plain === bare ? s : plain;
}

/** A "-->" in the text would end the cue. */
function plainMarkup(s: string): string {
  const tagged = plainRefs(s.replace(FONT_TAG, '')).replace(
    /<([^<>]*)>|</g,
    (_, inner: string | undefined) => (inner === undefined ? '‹' : plainTag(inner)),
  );
  return plainSeams(tagged).replace(/-->/g, '--&gt;');
}

/**
 * One converted cue's text.
 *
 * SubRip in this corpus routinely carries ASS override blocks such as {\an8}, which a viewer
 * would otherwise read as dialogue. Only a bare ampersand is escaped: WebVTT decodes character
 * references, and "&amp;amp;" would show the viewer the markup.
 */
function cueText(s: string): string {
  // A line that held only an override block is empty now, and an empty line ends a cue.
  const text = stripAssOverrides(s)
    .split('\n')
    .filter((l) => l.trim() !== '')
    .join('\n');
  return plainMarkup(text).replace(/&(?!(?:[a-zA-Z][a-zA-Z0-9]*|#\d+|#x[0-9a-fA-F]+);)/g, '&amp;');
}

/** `1:2:3,40` and `01:02:03.400` both become `01:02:03.400`. */
function vttTime(h: string, m: string, s: string, frac: string): string {
  const ms = `${frac}000`.slice(0, 3);
  return `${h.padStart(2, '0')}:${m.padStart(2, '0')}:${s.padStart(2, '0')}.${ms}`;
}

const SRT_CUE =
  /(\d{1,3}):(\d{1,2}):(\d{1,2})[,.](\d{1,3})\s*-->\s*(\d{1,3}):(\d{1,2}):(\d{1,2})[,.](\d{1,3})([^\n]*)/;

/**
 * SubRip to WebVTT.
 *
 * Sequence numbers are dropped rather than kept as cue identifiers: they are an
 * artefact of the format, they are frequently wrong or duplicated in this corpus, and
 * WebVTT does not need them.
 */
export function srtToVtt(input: string): string {
  const text = normaliseNewlines(input);
  const blocks = text.split(/\n{2,}/);
  const out: string[] = ['WEBVTT', ''];
  let cues = 0;

  for (const block of blocks) {
    const lines = block.split('\n').filter((l) => l.trim() !== '');
    // More than one when the line between two cues holds a space.
    const at = lines.flatMap((l, i) => (SRT_CUE.test(l) ? [i] : []));

    for (const [n, idx] of at.entries()) {
      const m = SRT_CUE.exec(lines[idx] as string);
      if (!m) continue;
      const [, h1, m1, s1, f1, h2, m2, s2, f2] = m as unknown as string[];

      // Anything before the first timing line is a sequence number. After one comes
      // text, up to the next cue and its number.
      const next = at[n + 1];
      let end = next ?? lines.length;
      if (next !== undefined && end > idx + 1 && /^\s*\d+\s*$/.test(lines[end - 1] as string))
        end--;
      const body = lines.slice(idx + 1, end).filter((l) => !/^X1:\d/.test(l));
      const text = cueText(body.join('\n'));
      if (text === '') continue;

      out.push(
        `${vttTime(h1 as string, m1 as string, s1 as string, f1 as string)} --> ${vttTime(h2 as string, m2 as string, s2 as string, f2 as string)}`,
      );
      out.push(text);
      out.push('');
      cues++;
    }
  }

  if (cues === 0) throw new ConvertError('no cues found in srt input');
  return out.join('\n');
}

/** `{\an8}`, `{\i1}` and friends. Styling we cannot express, so it is removed. */
function stripAssOverrides(s: string): string {
  // Up to the last one that ends: an open one behind it would be looked for to the end of the
  // file, and so would each of thousands.
  const end = s.lastIndexOf('}') + 1;
  return (s.slice(0, end).replace(/\{[^}]*\}/g, '') + s.slice(end))
    .replace(/\\[Nn]/g, '\n')
    .replace(/\\h/g, ' ');
}

/** Far above the ten or so any file has. */
const MAX_COLUMNS = 64;

const ASS_TIME = /^(\d{1,3}):(\d{1,2}):(\d{1,2})[.,](\d{1,3})$/;

/**
 * SubStation Alpha (v4 and v4+) to WebVTT.
 *
 * Reads the `[Events]` Format line rather than assuming field order, because ASS
 * permits any order and files in this corpus use several. Comment and non-Dialogue
 * events are skipped.
 */
export function assToVtt(input: string): string {
  const lines = normaliseNewlines(input).split('\n');
  let fields: { count: number; start: number; end: number; text: number } | null = null;
  let inEvents = false;
  const cues: { start: string; end: string; text: string }[] = [];

  for (const raw of lines) {
    const line = raw.trim();
    if (/^\[.*\]$/.test(line)) {
      inEvents = /^\[events\]$/i.test(line);
      fields = null;
      continue;
    }
    if (!inEvents) continue;

    if (/^Format\s*:/i.test(line)) {
      const names = line
        .slice(line.indexOf(':') + 1)
        .split(',')
        .map((f) => f.trim().toLowerCase());
      // Looked up here and not at every event, of which a file has thousands.
      const [start, end, text] = ['start', 'end', 'text'].map((f) => names.indexOf(f)) as [
        number,
        number,
        number,
      ];
      const usable = names.length <= MAX_COLUMNS && start >= 0 && end >= 0 && text >= 0;
      fields = usable ? { count: names.length, start, end, text } : null;
      continue;
    }
    if (!/^Dialogue\s*:/i.test(line) || !fields) continue;

    // Text is last by definition and may itself contain commas, so split only as far
    // as the field count and keep the remainder whole.
    const values = line.slice(line.indexOf(':') + 1).split(',');
    const head = values.slice(0, fields.count - 1).map((v) => v.trim());
    const tail = values.slice(fields.count - 1).join(',');
    const row = [...head, tail];

    const a = ASS_TIME.exec((row[fields.start] ?? '').trim());
    const b = ASS_TIME.exec((row[fields.end] ?? '').trim());
    if (!a || !b) continue;

    const text = stripAssOverrides(row[fields.text] ?? '').trim();
    if (!text) continue;

    cues.push({
      start: vttTime(a[1] as string, a[2] as string, a[3] as string, a[4] as string),
      end: vttTime(b[1] as string, b[2] as string, b[3] as string, b[4] as string),
      text,
    });
  }

  if (cues.length === 0) throw new ConvertError('no dialogue events found in ass input');

  // ASS does not require chronological order; WebVTT does.
  cues.sort((x, y) => (x.start < y.start ? -1 : x.start > y.start ? 1 : 0));

  const out: string[] = ['WEBVTT', ''];
  for (const c of cues) {
    out.push(`${c.start} --> ${c.end}`);
    out.push(cueText(c.text));
    out.push('');
  }
  return out.join('\n');
}

/** A timing line, also with a number or blanks in it, and what follows the two times on it. */
const TIMING = /^([\s:.,]*\d[\s\d:.,]*-->[\s\d:.,]*\d)([\s\S]*)$/;

/**
 * A WebVTT or SubRip file with the same markup as a converted one. A file that holds nothing else
 * comes back byte for byte.
 */
function plainVtt(text: string): string {
  // Each line, and after it how it ends.
  const rows = text.split(/(\r\n?|\n)/);
  let out = '';
  let block = '';
  for (let i = 0; i < rows.length; i += 2) {
    const line = rows[i] as string;
    const end = rows[i + 1] ?? '';
    const m = TIMING.exec(line);
    if (!m && line.trim() !== '') {
      block += line + end;
      continue;
    }
    out += plainMarkup(block);
    out += m ? (m[1] as string) + (m[2] as string).replace(/[^\p{L}\p{N}\s:%.,_-]+/gu, '') : line;
    out += end;
    block = '';
  }
  return out + plainMarkup(block);
}

/**
 * A file for a player that reads its format itself: the same file, with the markup a page
 * may get. Formats that hold no markup come back as they are.
 */
export function plainFile(text: string, format: string): string {
  const f = format.toLowerCase();
  if (f === 'vtt' || f === 'srt') return plainVtt(text);
  if (f !== 'ass' && f !== 'ssa') return text;
  // Only the lines of dialogue: an embedded font is text with < and > in it.
  return text
    .split('\n')
    .map((l) => (/dialogue/i.test(l) ? plainMarkup(l) : l))
    .join('\n');
}

/**
 * Refuses a format that is neither srt, vtt, ass or ssa nor one the page listed itself: what
 * such a file holds is not known.
 */
export function checkFormat(format: string, listed: readonly string[] = []): void {
  const f = format.toLowerCase();
  if (CONVERTIBLE.has(f) || listed.some((l) => l.toLowerCase() === f)) return;
  throw new SubtitleDbError({
    message: `the subtitle is in the format "${format}", not srt, vtt, ass or ssa`,
    code: 'download_failed',
  });
}

/** Convert one subtitle to WebVTT. A WebVTT file keeps its styles, notes and settings. */
export function toVtt(text: string, format: string): string {
  const f = format.toLowerCase();
  if (f === 'vtt') {
    const s = plainVtt(normaliseNewlines(text));
    return /^WEBVTT/.test(s) ? s : `WEBVTT\n\n${s}`;
  }
  if (f === 'srt') return srtToVtt(text);
  if (f === 'ass' || f === 'ssa') return assToVtt(text);
  throw new ConvertError(`cannot convert ${format} to vtt`);
}

/**
 * The MIME type a subtitle of this format should be served as.
 *
 * Every adapter here hands its player a blob rather than the API URL, and the type
 * on that blob is not decoration: a player that sniffs the response, and ArtPlayer
 * does when no explicit type is given, picks its parser from it. Declared once
 * because it was written out twice and the two copies were already free to drift.
 */
export function subtitleMime(format: string): string {
  const f = format.toLowerCase();
  if (f === 'vtt') return 'text/vtt';
  if (f === 'ass' || f === 'ssa') return 'text/x-ssa';
  return 'text/plain';
}
