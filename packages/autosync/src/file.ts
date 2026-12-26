/** A subtitle file as a page has it: what in it is spoken, and its lines at other times. */
import {
  ConvertError,
  type Cue,
  decodeBytes,
  parseVtt,
  type SubtitleFile,
  toVtt,
} from '@subtitledb/core';
import type { Span } from './align.js';

export interface FileText {
  text: string;
  /** srt, vtt, ass, ssa, or nothing for a file that is none of these. */
  format: string;
}

/** How long a host may take over a subtitle file, in milliseconds. */
const PATIENCE = 30_000;

/** The format, by what the file says: an address may end in anything. */
function formatOf(text: string): string {
  if (/^\s*WEBVTT/.test(text)) return 'vtt';
  if (/^[ \t]*\[(?:script info|events)\]/im.test(text)) return 'ass';
  return text.includes('-->') ? 'srt' : '';
}

async function download(url: string): Promise<ArrayBuffer> {
  try {
    const from = await fetch(url, { signal: AbortSignal.timeout(PATIENCE) });
    if (!from.ok) throw new Error(`the host answered ${from.status}`);
    return await from.arrayBuffer();
  } catch (e) {
    throw new Error(`${url}: ${(e as Error).message}`);
  }
}

export async function readFile(file: SubtitleFile): Promise<FileText> {
  // A page that looked for a <track> it does not have.
  if (!file) throw new Error('no subtitle file was given');
  let text: string;
  if (typeof file === 'string' && /[\r\n]/.test(file.trim())) text = file;
  else {
    const url = typeof file === 'string' ? file : 'src' in file ? file.src : null;
    const bytes = url === null ? await (file as Blob).arrayBuffer() : await download(url);
    text = decodeBytes(new Uint8Array(bytes));
  }
  return { text: text.replace(/^\uFEFF/, ''), format: formatOf(text) };
}

/** What is heard and not said: `[door slams]`, `(sighs)`, a song after its note. And tags. */
const NOISE = /<[^<>]*>|\[[^[\]]*\]|\([^()]*\)|（[^（）]*）|[♪♫#].*/g;
/** Nobody speaks a line for that long: it is a logo, a notice or a wrong end. In milliseconds. */
const LONG = 30_000;
/** What starts within this of the line before belongs to it. In milliseconds. */
const SAME = 1000;

/** Start and end of the lines somebody speaks, in seconds of the file and in order. */
export function linesOf({ text, format }: FileText): Span[] {
  if (!format) throw new ConvertError('this is not an srt, vtt, ass or ssa file');
  return spoken(parseVtt(toVtt(text, format)));
}

/**
 * The same from a file that was read already. One line is on at a time: signs and songs are
 * drawn in layers, by the syllable or picture by picture, which makes hundreds of cues of one
 * line, and captions that roll stay on under the next.
 */
export function spoken(file: readonly Cue[]): Span[] {
  const cues = file
    .filter((c) => c.end > c.start && c.end - c.start < LONG)
    .sort((a, b) => a.start - b.start);
  const said = cues.filter((c) => /[^\s-]/.test(c.text.replace(/\s+/g, ' ').replace(NOISE, '')));
  const lines: Span[] = [];
  let last: Span | undefined;
  let before = 0;
  // Mostly noises: a film like that is told by them.
  for (const { start, end } of said.length > cues.length / 2 ? said : cues) {
    if (last && start - before < SAME) last[1] = Math.max(last[1], end / 1000);
    else {
      if (last) last[1] = Math.min(last[1], start / 1000);
      last = [start / 1000, end / 1000];
      lines.push(last);
    }
    before = start;
  }
  return lines;
}

/** `0:00:01.50` in ASS, `00:00:01,500` in SRT, and without the hours in WebVTT. */
const CLOCK = /(?:\d{1,3}:)?\d{1,2}:\d{1,2}[.,]\d{1,3}/;
const TIMES = new RegExp(`(${CLOCK.source})(\\s*-->\\s*)(${CLOCK.source})`);
/** When a word of a WebVTT line comes: `never<00:01:00.500> gonna`. */
const WORD = new RegExp(`<(${CLOCK.source})>`, 'g');
const HOUR = 3_600_000;

function clockMs(clock: string): number {
  const [s, m, h] = clock.replace(',', '.').split(':').reverse();
  return Math.round(((Number(h ?? 0) * 60 + Number(m)) * 60 + Number(s)) * 1000);
}

/** `ms`, written with the digits and the comma or dot that `like` has. */
function clockLike(like: string, ms: number): string {
  const [, hours, dot, { length }] = /^(?:(\d+):(?=\d+:))?.*([.,])(\d+)$/.exec(like) as unknown as [
    string,
    string | undefined,
    string,
    string,
  ];
  const unit = 10 ** (3 - length);
  const at = Math.round(Math.max(0, ms) / unit) * unit;
  const h = Math.floor(at / HOUR);
  // Minutes and what comes after them, of `1970-01-01T00:12:34.567Z`.
  const rest = new Date(at % HOUR)
    .toISOString()
    .slice(14, 20 + length)
    .replace('.', dot);
  return hours || h ? `${String(h).padStart(hours?.length ?? 2, '0')}:${rest}` : rest;
}

type At = (start: number, end: number) => [start: number, end: number] | null;

/**
 * Moves the lines of a whole srt, vtt, ass or ssa file and touches nothing else in it:
 * styles, positions, notes and numbers stay as they are. `at` is given the start and end of
 * a line in milliseconds and answers where they belong, or null for a line to take out.
 */
export function retime({ text, format }: FileText, at: At): string {
  const rows = text.split(/\r\n?|\n/);
  return (/^(?:ass|ssa)$/i.test(format) ? events(rows, at) : cues(rows, at)).join('\n');
}

/** Of ASS, where a line is one row, with its fields in the order that a row before it tells. */
function events(rows: string[], at: At): string[] {
  let from = -1;
  let to = -1;
  return rows.flatMap((row) => {
    const fields = row.split(',');
    if (/^\s*Format\s*:/i.test(row)) {
      const names = fields.map((f) => f.replace(/^.*:/, '').trim().toLowerCase());
      from = names.indexOf('start');
      to = names.indexOf('end');
    }
    const [start, end] = [from, to].map((i) => CLOCK.exec(fields[i] ?? '')?.[0]);
    if (!start || !end || !/^\s*Dialogue\s*:/i.test(row)) return row;
    const now = at(clockMs(start), clockMs(end));
    if (!now) return [];
    fields[from] = (fields[from] as string).replace(start, clockLike(start, now[0]));
    fields[to] = (fields[to] as string).replace(end, clockLike(end, now[1]));
    return fields.join(',');
  });
}

/** Of SRT and WebVTT. */
function cues(rows: string[], at: At): string[] {
  const out: string[] = [];
  /** In a cue that was taken out: up to the next blank row. */
  let gone = false;
  /** Where a time in the text of the cue belongs. */
  let word = (ms: number) => ms;
  for (const row of rows) {
    const m = TIMES.exec(row);
    if (!m) {
      const blank = !row.trim();
      // One blank row is enough where a cue was.
      if (!gone || (blank && out.at(-1)?.trim()))
        out.push(row.replace(WORD, (_, t) => `<${clockLike(t, word(clockMs(t)))}>`));
      if (blank) gone = false;
      continue;
    }
    const [times, start, arrow, end] = m as unknown as [string, string, string, string];
    const from = clockMs(start);
    const length = clockMs(end) - from;
    const now = at(from, from + length);
    gone = !now;
    if (now) {
      word = (ms) => now[0] + ((ms - from) * (now[1] - now[0])) / (length || 1);
      out.push(row.replace(times, `${clockLike(start, now[0])}${arrow}${clockLike(end, now[1])}`));
    } else {
      // Its number, or its name in WebVTT, stands on the row before.
      const name = out.at(-1)?.trim() ?? '';
      const own = /^\d+$/.test(name) || (!out.at(-2)?.trim() && !name.startsWith('WEBVTT'));
      if (name && own) out.pop();
    }
  }
  return out;
}
