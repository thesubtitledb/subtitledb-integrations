/**
 * HLS playlists. A master playlist names variants and audio renditions; a media
 * playlist lists segments with durations. Both are line formats, so this is a
 * tokeniser and not much else. URIs come back absolute.
 */
import type { Sound } from '../asr/protocol.js';
import { pickSound } from './soundtrack.js';

export interface HlsRendition {
  groupId: string;
  name: string;
  language: string | null;
  isDefault: boolean;
  uri: string | null;
}

export interface HlsVariant {
  uri: string;
  bandwidth: number;
  codecs: string | null;
  audioGroup: string | null;
}

/** What a segment is locked with: `METHOD`, where the key is, and where its cipher starts. */
export interface HlsKey {
  method: string;
  uri: string;
  iv: Uint8Array<ArrayBuffer>;
}

export interface HlsSegment {
  uri: string;
  start: number;
  duration: number;
  byteRange: [number, number] | null;
  key: HlsKey | null;
  /** The init segment (fMP4), or null for TS. */
  map: { uri: string; byteRange: [number, number] | null; key: HlsKey | null } | null;
  /** Segments of one part share a clock. A discontinuity starts the next. */
  part: number;
  /** The host does not have it. */
  gap: boolean;
}

export type HlsPlaylist =
  | { kind: 'master'; variants: HlsVariant[]; audio: HlsRendition[] }
  | { kind: 'media'; segments: HlsSegment[]; endlist: boolean; targetDuration: number };

function attrs(line: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  for (let m = re.exec(line); m; m = re.exec(line)) {
    out[m[1] as string] = m[3] ?? (m[2] as string);
  }
  return out;
}

function resolve(uri: string, base: string): string {
  try {
    return new URL(uri, base).href;
  } catch {
    return uri;
  }
}

/** `n@o` byte ranges; an omitted offset continues from the previous segment. */
function byteRange(v: string | undefined, prevEnd: number): [number, number] | null {
  if (!v) return null;
  const m = /^(\d+)(?:@(\d+))?$/.exec(v.trim());
  if (!m) return null;
  const n = Number(m[1]);
  const o = m[2] !== undefined ? Number(m[2]) : prevEnd;
  return [o, o + n];
}

/** An IV as 32 hex digits, or a segment's number written as one. */
function ivOf(v: string | number): Uint8Array<ArrayBuffer> {
  const hex = typeof v === 'number' ? v.toString(16) : v.replace(/^0x/i, '');
  const full = hex.padStart(32, '0');
  return Uint8Array.from({ length: 16 }, (_, i) => Number.parseInt(full.substr(2 * i, 2), 16));
}

export function parseM3u8(text: string, baseUrl: string): HlsPlaylist {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) {
    const variants: HlsVariant[] = [];
    const audio: HlsRendition[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] as string;
      if (line.startsWith('#EXT-X-MEDIA:')) {
        const a = attrs(line.slice(13));
        if (a.TYPE !== 'AUDIO') continue;
        audio.push({
          groupId: a['GROUP-ID'] ?? '',
          name: a.NAME ?? '',
          language: a.LANGUAGE ?? null,
          isDefault: a.DEFAULT === 'YES',
          uri: a.URI ? resolve(a.URI, baseUrl) : null,
        });
      } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
        const a = attrs(line.slice(18));
        const next = lines[i + 1];
        if (!next || next.startsWith('#')) continue;
        variants.push({
          uri: resolve(next, baseUrl),
          bandwidth: Number(a.BANDWIDTH ?? 0),
          codecs: a.CODECS ?? null,
          audioGroup: a.AUDIO ?? null,
        });
        i++;
      }
    }
    return { kind: 'master', variants, audio };
  }

  const segments: HlsSegment[] = [];
  let start = 0;
  let duration = 0;
  let map: HlsSegment['map'] = null;
  let key: (Omit<HlsKey, 'iv'> & { iv?: string }) | null = null;
  let sequence = 0;
  let part = 0;
  let gap = false;
  let range: string | undefined;
  let prevEnd = 0;
  let endlist = false;
  let targetDuration = 0;
  for (const line of lines) {
    if (line.startsWith('#EXTINF:')) {
      duration = Number.parseFloat(line.slice(8));
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      range = line.slice(17);
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const a = attrs(line.slice(11));
      const uri = resolve(a.URI ?? '', baseUrl);
      // Locked only by a key that names an IV: an init segment has no number to make one of.
      const lock = key?.iv ? { ...key, iv: ivOf(key.iv) } : null;
      map = a.URI ? { uri, byteRange: byteRange(a.BYTERANGE, 0), key: lock } : null;
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const a = attrs(line.slice(11));
      const { METHOD: method = '', URI = '', IV: iv } = a;
      key = method === 'NONE' ? null : { method, uri: resolve(URI, baseUrl), iv };
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      sequence = Number(line.slice(22));
    } else if (line === '#EXT-X-DISCONTINUITY') {
      part++;
    } else if (line === '#EXT-X-GAP') {
      gap = true;
    } else if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = Number(line.slice(22));
    } else if (line === '#EXT-X-ENDLIST') {
      endlist = true;
    } else if (!line.startsWith('#')) {
      const br = byteRange(range, prevEnd);
      segments.push({
        uri: resolve(line, baseUrl),
        start,
        duration,
        byteRange: br,
        key: key && { ...key, iv: ivOf(key.iv ?? sequence + segments.length) },
        map,
        part,
        gap,
      });
      if (br) prevEnd = br[1];
      start += duration;
      duration = 0;
      gap = false;
      range = undefined;
    }
  }
  return { kind: 'media', segments, endlist, targetDuration };
}

/**
 * Which audio playlist to read from a master: a rendition of the cheapest variant's
 * audio group (the one wanted, else the default), or the variant itself when its audio
 * is muxed in. `sound` is its name, which no other in the group has.
 */
export function pickHlsAudio(
  master: Extract<HlsPlaylist, { kind: 'master' }>,
  want?: Sound,
): { uri: string; sound: string } | null {
  const variant = [...master.variants].sort((a, b) => a.bandwidth - b.bandwidth)[0];
  const group = master.audio.filter((a) => (variant ? a.groupId === variant.audioGroup : a.uri));
  const one =
    pickSound(group, want, (a) => ({ names: [a.name], lang: a.language })) ??
    group.find((a) => a.isDefault) ??
    group[0];
  // One without a URI is inside the variant.
  const uri = one?.uri ?? variant?.uri;
  return uri ? { uri, sound: one?.name ?? '' } : null;
}
