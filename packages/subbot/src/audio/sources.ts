/**
 * Where the audio frames come from, by container and by how the bytes arrive.
 *
 * A source (a file, a URL with Range support, a playlist of segments) answers the frames
 * for any span of time, and reads the least it can: a window of a flat MP4 is a few Range
 * requests, a window of HLS is one or two segments.
 */
import type { Sound, Wanted } from '../asr/protocol.js';
import { SubbotError } from '../errors.js';
import { be, concat, type Fetch, fetchPart, fromBlob, fromUrl, Reader, readAll } from './bytes.js';
import type { AudioCodec, EncodedChunk } from './codec.js';
import { type DashAudio, type DashSegment, parseMpd } from './dash.js';
import * as ebml from './ebml.js';
import { type HlsKey, type HlsSegment, parseM3u8, pickHlsAudio } from './hls.js';
import * as mp4 from './mp4.js';
import { TsDemuxer, TURN } from './ts.js';

export interface Source {
  duration: number;
  codec: AudioCodec;
  container: string;
  /** Which of its soundtracks this is, to tell one from another. None where it can have one. */
  sound?: string;
  /**
   * `signal` aborted, no more is asked for and it rejects. `whole`: where the sound comes in
   * segments or clusters, those nearest by, and all that is in them.
   */
  chunks(t0: number, t1: number, signal?: AbortSignal, whole?: boolean): Promise<EncodedChunk[]>;
  trim?(keep: Array<[number, number]>): void;
}

/** Whole pieces that come to this much of a stretch are as good as all of it. */
const ENOUGH = 0.9;

/**
 * The pieces in a row that are nearest to a stretch and about as long: the first, and the one
 * behind the last. None where they are so long that most of them would be decoded for nothing.
 */
function nearest(
  pieces: ReadonlyArray<readonly [start: number, end: number]>,
  t0: number,
  t1: number,
): [number, number] {
  let row: [number, number] = [0, 0];
  let off = Number.POSITIVE_INFINITY;
  let j = 0;
  for (const [i, [start]] of pieces.entries()) {
    while (j < pieces.length && (pieces[j] as [number, number])[1] - start < ENOUGH * (t1 - t0))
      j++;
    const end = pieces[j]?.[1];
    if (end === undefined) break;
    const far = Math.abs(start + end - t0 - t1);
    if (far < off && end - start <= 2 * (t1 - t0)) [off, row] = [far, [i, j + 1]];
  }
  return row;
}

export function sniff(head: Uint8Array): 'mp4' | 'mkv' | 'ts' | 'm3u8' | 'mpd' | null {
  if (head.length >= 8 && be.fourcc(head, 4) === 'ftyp') return 'mp4';
  if (
    head.length >= 8 &&
    ['moov', 'moof', 'styp', 'sidx', 'free', 'mdat'].includes(be.fourcc(head, 4))
  )
    return 'mp4';
  if (head.length >= 4 && be.u32(head, 0) === 0x1a45dfa3) return 'mkv';
  if (head.length >= 376 && head[0] === 0x47 && head[188] === 0x47) return 'ts';
  const text = new TextDecoder().decode(head.subarray(0, 512));
  if (text.startsWith('#EXTM3U')) return 'm3u8';
  if (/^\s*(<\?xml[^>]*>\s*)?<MPD/.test(text)) return 'mpd';
  return null;
}

// ---- flat and fragmented MP4 files ------------------------------------------------

export class Mp4Source implements Source {
  duration = 0;
  codec!: AudioCodec;
  container = 'mp4';
  sound?: string;
  private track!: mp4.Mp4Track;
  private tracks = new Map<number, mp4.Mp4Track>();
  /** For a fragmented file: every moof's byte extent, in order, with its first time. */
  private frags: Array<{ start: number; end: number; t: number }> | null = null;

  constructor(private readonly r: Reader) {}

  async open(want?: Sound): Promise<this> {
    // Walk the top-level boxes by header alone. The moov may sit after a multi-GB
    // mdat, and only its header has to be read to skip it. Once the moov is read the walk
    // ends where the media starts, and with a sample table at once: a server that names
    // no length sends the whole file before it can say that nothing more comes.
    let p = 0;
    let moovEnd = 0;
    let movie: mp4.Movie | null = null;
    let track: mp4.Mp4Track | null = null;
    let sidx: mp4.Sidx | null = null;
    let sidxEnd = 0;
    for (let guard = 0; guard < 64 && !track?.samples.length; guard++) {
      const head = await this.r.read(p, p + 16);
      if (head.length < 8) break;
      const [b] = mp4.boxes(head, 0, head.length);
      if (!b) break;
      const box: mp4.Box = { ...b, start: p, end: p + b.size };
      if (movie && (box.type === 'moof' || box.type === 'mdat')) break;
      if (box.type === 'moov') {
        const bytes = await this.r.read(box.start, box.end);
        movie = mp4.parseMoov(bytes, { ...box, start: 0, end: bytes.length });
        track = mp4.pickAudio(movie, want);
        moovEnd = box.end;
      }
      if (box.type === 'sidx' && !sidx) {
        const bytes = await this.r.read(box.start, box.end);
        sidx = mp4.parseSidx(bytes, { ...box, start: 0, end: bytes.length });
        sidxEnd = box.end;
      }
      if (box.size === 0 || box.size < box.head) break;
      p = box.end;
      if (this.r.size !== null && p >= this.r.size) break;
    }
    if (!movie) throw new SubbotError('no moov box in the MP4', 'unsupported_container');
    if (!track) throw new SubbotError('the MP4 has no audio track', 'no_audio_track');
    this.track = track;
    this.sound = String(track.id);
    this.codec = track.codec as AudioCodec;
    for (const t of movie.tracks) this.tracks.set(t.id, t);
    this.duration = track.duration
      ? track.duration / track.timescale
      : movie.duration / movie.timescale;

    if (track.samples.length === 0) {
      // Fragmented. Index the moofs from the sidx when there is one, else by walking.
      const frags: Array<{ start: number; end: number; t: number }> = [];
      if (sidx) {
        let off = sidxEnd + sidx.firstOffset;
        let t = sidx.earliest / sidx.timescale;
        for (const ref of sidx.refs) {
          frags.push({ start: off, end: off + ref.size, t });
          off += ref.size;
          t += ref.dur / sidx.timescale;
        }
      } else {
        let q = moovEnd;
        const size = this.r.size ?? Number.POSITIVE_INFINITY;
        while (q + 8 <= size) {
          const head = await this.r.read(q, q + 16);
          const [b] = mp4.boxes(head, 0, head.length);
          if (!b || b.size < 8) break;
          if (b.type === 'moof') {
            const moof = await this.r.read(q, q + b.size);
            const run = mp4
              .parseMoof(moof, { ...b, start: 0, end: moof.length }, this.tracks)
              .find((x) => x.trackId === track.id);
            const t = run?.samples[0]
              ? run.samples[0].dts / track.timescale
              : (frags[frags.length - 1]?.t ?? 0);
            // The fragment's data is the mdat that follows the moof.
            const next = await this.r.read(q + b.size, q + b.size + 16);
            const [m] = mp4.boxes(next, 0, next.length);
            const end = m && m.type === 'mdat' ? q + b.size + m.size : q + b.size;
            frags.push({ start: q, end, t });
            q = end;
          } else q += b.size;
        }
      }
      this.frags = frags;
      if (!this.duration && frags.length) this.duration = (frags[frags.length - 1]?.t ?? 0) + 10;
    }
    return this;
  }

  async chunks(t0: number, t1: number, signal?: AbortSignal): Promise<EncodedChunk[]> {
    const track = this.track;
    if (!this.frags) {
      const samples = mp4.samplesBetween(track, t0, t1);
      const ranges = mp4.extents(samples);
      const parts = await readAll(ranges, ([a, b]) => this.r.src.read(a, b), signal);
      const out: EncodedChunk[] = [];
      for (const [i, [a, b]] of ranges.entries()) {
        const bytes = parts[i] as Uint8Array;
        out.push(
          ...mp4.chunksOf(
            samples.filter((s) => s.offset >= a && s.offset + s.size <= b),
            track,
            bytes,
            a,
          ),
        );
      }
      return out;
    }
    const out: EncodedChunk[] = [];
    const frags = this.frags.filter(
      (f, i, all) => (all[i + 1]?.t ?? Number.POSITIVE_INFINITY) > t0 && f.t < t1,
    );
    const parts = await readAll(frags, (f) => this.r.src.read(f.start, f.end), signal);
    for (const [i, f] of frags.entries()) {
      const bytes = parts[i] as Uint8Array;
      const room = mp4.roomIn(bytes);
      for (const moof of mp4.boxes(bytes).filter((b) => b.type === 'moof')) {
        for (const run of mp4.parseMoof(bytes, moof, this.tracks, f.start, room)) {
          if (run.trackId !== track.id) continue;
          for (const c of mp4.chunksOf(run.samples, track, bytes))
            if (c.ts < t1 && c.ts + c.dur > t0) out.push(c);
        }
      }
    }
    return out;
  }
}

// ---- Matroska and WebM ---------------------------------------------------------------

export class MkvSource implements Source {
  duration = 0;
  codec!: AudioCodec;
  container = 'mkv';
  sound?: string;
  private h!: ebml.MkvHeader;
  /** Clusters read so far, by time: a file without Cues has no other index. */
  private readonly seen = new Map<number, number>();
  private track!: ebml.MkvTrack;

  constructor(private readonly r: Reader) {}

  async open(want?: Sound): Promise<this> {
    const h = await ebml.readHeader(this.r);
    if (!h) throw new SubbotError('not a Matroska file', 'unsupported_container');
    const track = ebml.pickAudio(h, want);
    if (!track) throw new SubbotError('the file has no audio track', 'no_audio_track');
    this.h = h;
    this.track = track;
    this.sound = String(track.number);
    this.codec = track.codec as AudioCodec;
    this.duration = h.duration;
    return this;
  }

  async chunks(
    t0: number,
    t1: number,
    signal?: AbortSignal,
    whole?: boolean,
  ): Promise<EncodedChunk[]> {
    const { cues, segmentStart, timestampScale } = this.h;
    const out: EncodedChunk[] = [];
    let p = ebml.clusterFor(this.h, t0);
    for (const [at, t] of this.seen) if (t <= t0 && at > p) p = at;
    let end = this.h.segmentEnd ?? this.r.size ?? Number.POSITIVE_INFINITY;
    let [from, to] = [t0 - 0.5, t1];
    let { r } = this;
    if (whole) {
      const times = cues.map((c) => (c.time * timestampScale) / 1e9);
      const [i, j] = nearest(
        times.map((t, k) => [t, times[k + 1] ?? this.duration]),
        t0,
        t1,
      );
      const [first, behind] = [cues[i], cues[j]];
      if (j && first && behind && behind.position > first.position) {
        // The Cues say where all of it is: one request, and nothing around it.
        [p, end] = [segmentStart + first.position, segmentStart + behind.position];
        [from, to] = [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY];
        r = await r.part(p, end);
      }
    }
    for (let guard = 0; guard < 100000 && p < end; guard++) {
      signal?.throwIfAborted();
      const head = await r.read(p, p + 16);
      const e = ebml.element(head, 0);
      if (!e) break;
      if (e.id !== ebml.EBML_ID.Cluster) {
        if (e.size === ebml.EBML_UNKNOWN) break;
        p += e.start + e.size;
        continue;
      }
      // A cluster is read whole: its audio blocks sit between video frames, and one
      // read of the lot costs less than a read per block.
      const size = e.size === ebml.EBML_UNKNOWN ? 4 * 1024 * 1024 : e.size;
      const bytes = await r.read(p, p + e.start + size);
      const cluster = ebml.parseCluster(bytes, {
        ...e,
        start: e.start,
        size: e.size === ebml.EBML_UNKNOWN ? ebml.EBML_UNKNOWN : e.size,
      });
      this.seen.set(p, (cluster.time * this.h.timestampScale) / 1e9);
      const chunks = ebml.chunksOfCluster(this.h, this.track, cluster);
      for (const c of chunks) if (c.ts < to && c.ts >= from) out.push(c);
      // All that follows is later still, and a cluster is seconds of the picture too.
      const last = chunks[chunks.length - 1]?.ts;
      if (last !== undefined && last >= to) break;
      p += e.size === ebml.EBML_UNKNOWN ? cluster.end : e.start + e.size;
    }
    return out;
  }
}

// ---- MPEG-TS files ---------------------------------------------------------------------

/**
 * A whole TS file has no index, so a time is found by bitrate: guess the byte
 * offset, read there, see what time it is, correct once or twice.
 */
export class TsFileSource implements Source {
  duration = 0;
  codec!: AudioCodec;
  container = 'ts';
  private firstPts = 0;
  private bytesPerSecond = 0;

  constructor(private readonly r: Reader) {}

  private async probe(at: number): Promise<{ pts: number; first: number; at: number } | null> {
    const bytes = await this.r.src.read(at, at + 512 * 1024);
    const d = new TsDemuxer();
    const chunks = d.push(bytes).concat(d.end());
    if (!this.codec && d.codec) this.codec = d.codec;
    const pts = chunks[0]?.ts;
    return pts === undefined ? null : { pts, first: d.first ?? pts, at };
  }

  async open(): Promise<this> {
    const head = await this.probe(0);
    if (!head || !this.codec)
      throw new SubbotError('no audio stream in the TS file', 'no_audio_track');
    this.firstPts = head.first;
    // Sent whole and with no length told: that is known at its end, and asking for a byte
    // no file has waits for it.
    const past = Number.MAX_SAFE_INTEGER;
    if (this.r.size === null) await this.r.src.read(past - 1, past).catch(() => {});
    const size = this.r.size;
    if (size === null) throw new SubbotError('the TS file has no known length', 'audio_unreadable');
    const tail = await this.probe(Math.max(0, size - 1024 * 1024));
    const lastPts = tail?.pts ?? head.pts;
    const span = Math.max(1, lastPts - head.first);
    this.bytesPerSecond = Math.max(1, (size - (tail?.at ?? 0)) / span);
    this.duration = span + 2;
    return this;
  }

  async chunks(t0: number, t1: number, signal?: AbortSignal): Promise<EncodedChunk[]> {
    const size = this.r.size ?? 0;
    let at = Math.max(0, Math.floor(((t0 - 1) * this.bytesPerSecond) / 188) * 188);
    // Two corrections: the bitrate is an average and a scene can be far from it.
    for (let i = 0; i < 2; i++) {
      const p = await this.probe(at);
      if (!p) break;
      const off = p.pts - this.firstPts - (t0 - 1);
      if (Math.abs(off) < 0.5) break;
      at = Math.max(
        0,
        Math.min(size - 188, Math.floor((at - off * this.bytesPerSecond) / 188) * 188),
      );
    }
    const d = new TsDemuxer();
    const out: EncodedChunk[] = [];
    let p = at;
    for (let guard = 0; guard < 64 && p < size; guard++) {
      signal?.throwIfAborted();
      const bytes = await this.r.src.read(p, p + 512 * 1024);
      p += bytes.length;
      for (const c of d.push(bytes)) {
        const ts = c.ts - this.firstPts;
        if (ts >= t1 + 1) return out.map((x) => ({ ...x, ts: x.ts - this.firstPts }));
        if (ts >= t0 - 0.5) out.push(c);
      }
      if (bytes.length < 512 * 1024) break;
    }
    for (const c of d.end()) if (c.ts - this.firstPts >= t0 - 0.5) out.push(c);
    return out.map((x) => ({ ...x, ts: x.ts - this.firstPts }));
  }
}

// ---- segmented streams: HLS and DASH ---------------------------------------------------

interface Piece {
  uri: string;
  byteRange: [number, number] | null;
  key?: HlsKey | null;
}

interface Segment extends Piece {
  start: number;
  duration: number;
  init: Piece | null;
  part: number;
  gap?: boolean;
  /** How much later than `start` it is, as the nearest segment heard has it, and which that is. */
  late?: number;
  by?: number;
}

interface Init {
  tracks: Map<number, mp4.Mp4Track>;
  /** Null: there is no sound in it, as in some adverts. */
  track: mp4.Mp4Track | null;
}

/** What a segment holds, at its own times. */
interface Heard {
  chunks: EncodedChunk[];
  format: AudioCodec | null;
  /** The earliest one, of the sound or the picture: a player's clock goes by that. */
  at: number | null;
}

/** Closer than this, a segment's own times are the film's: a codec's delay, not a clock. */
const NEAR = 0.25;

/** What is on its way or here already is not asked for twice. What failed is. */
function once<K, V>(held: Map<K, Promise<V>>, k: K, get: () => Promise<V>): Promise<V> {
  const had = held.get(k);
  if (had) return had;
  const got = get();
  held.set(k, got);
  got.catch(() => held.delete(k));
  return got;
}

async function fetchRange(
  url: string,
  range: [number, number] | null,
  fetchFn: Fetch,
  what: Wanted = 'media',
): Promise<Uint8Array<ArrayBuffer>> {
  const headers = range ? { range: `bytes=${range[0]}-${range[1] - 1}` } : undefined;
  const res = await fetchPart(fetchFn, url, { headers }, what);
  if (!res.ok) throw new SubbotError(`${url} answered ${res.status}`, 'audio_unreadable');
  const bytes = new Uint8Array(await res.arrayBuffer());
  // A server that ignored the Range answers the whole file with 200.
  return range && res.status === 200 ? bytes.subarray(range[0], range[1]) : bytes;
}

/** When a segment is on the film's clock. */
const at = (s: Segment) => s.start + (s.late ?? 0);

/** Segments demuxed each on its own and put at the film's times, their audio kept until trimmed. */
export class SegmentedSource implements Source {
  duration = 0;
  codec!: AudioCodec;
  sound?: string;
  private segments: Segment[] = [];
  private readonly inits = new Map<string, Promise<Init>>();
  private readonly keys = new Map<string, Promise<CryptoKey>>();
  private readonly cache = new Map<number, Promise<EncodedChunk[]>>();
  private readonly others = new Map<string, AudioCodec>();
  /** What the clock of a part is ahead of the film's: anything, in a stream from a tape or a feed. */
  private readonly ahead = new Map<number, number>();

  constructor(
    readonly container: 'hls' | 'dash',
    private readonly fetchFn: Fetch,
    private readonly want?: Sound,
  ) {}

  /** A playlist or a manifest, and where it was found: what it names is next to that. */
  private async list(url: string): Promise<[string, string]> {
    const res = await this.fetchFn(url, {}, 'list');
    if (!res.ok) throw new SubbotError(`${url} answered ${res.status}`, 'audio_unreadable');
    return [await res.text(), res.url || url];
  }

  async openHls(url: string): Promise<this> {
    let playlist = parseM3u8(...(await this.list(url)));
    if (playlist.kind === 'master') {
      const audio = pickHlsAudio(playlist, this.want);
      if (!audio)
        throw new SubbotError('the HLS master names no playable rendition', 'no_audio_track');
      this.sound = audio.sound;
      playlist = parseM3u8(...(await this.list(audio.uri)));
    }
    if (playlist.kind !== 'media')
      throw new SubbotError('the HLS playlist has no segments', 'no_audio_track');
    if (!playlist.endlist)
      throw new SubbotError(
        'live HLS streams cannot be transcribed ahead',
        'unsupported_container',
      );
    const locked = playlist.segments.find((s) => s.key && s.key.method !== 'AES-128');
    if (locked)
      throw new SubbotError(`the audio is encrypted (${locked.key?.method})`, 'unsupported_codec');
    this.segments = playlist.segments.map((s: HlsSegment) => ({ ...s, init: s.map }));
    return this.finish();
  }

  async openDash(url: string): Promise<this> {
    const [text, at] = await this.list(url);
    if (/<MPD[^>]*\stype=["']dynamic/.test(text))
      throw new SubbotError(
        'live DASH streams cannot be transcribed ahead',
        'unsupported_container',
      );
    const periods = parseMpd(text, at, this.want);
    if (!periods.length)
      throw new SubbotError('the MPD has no audio adaptation set', 'no_audio_track');
    // The adverts of a film under DRM are not, and are no use without it.
    if (periods.some((p) => p.locked))
      throw new SubbotError('the audio is encrypted', 'unsupported_codec');
    this.sound = periods.map((p) => p.sound).join();
    for (const [part, { segments, indexed, init, ahead }] of periods.entries()) {
      this.ahead.set(part, ahead);
      const list = segments ?? (indexed ? await this.indexed(indexed, ahead) : []);
      for (const s of list) this.segments.push({ ...s, init, part });
    }
    if (this.segments.length === 0)
      throw new SubbotError('the MPD lists no audio segments', 'no_audio_track');
    return this.finish();
  }

  /** One file with a sidx: the index says where each subsegment is. */
  private async indexed(
    { uri, indexRange }: NonNullable<DashAudio['indexed']>,
    ahead: number,
  ): Promise<DashSegment[]> {
    const head = await fetchRange(uri, indexRange ?? [0, 64 * 1024], this.fetchFn);
    const box = mp4.boxes(head).find((b) => b.type === 'sidx');
    if (!box)
      throw new SubbotError('the MPD points at a file with no sidx', 'unsupported_container');
    const sidx = mp4.parseSidx(head, box);
    let off = (indexRange?.[0] ?? 0) + box.end + sidx.firstOffset;
    let t = sidx.earliest / sidx.timescale - ahead;
    return sidx.refs.map((ref) => {
      const duration = ref.dur / sidx.timescale;
      const s: DashSegment = { uri, byteRange: [off, off + ref.size], start: t, duration };
      off += ref.size;
      t += duration;
      return s;
    });
  }

  private async finish(): Promise<this> {
    const last = this.segments[this.segments.length - 1] as Segment;
    this.duration = last.start + last.duration;
    // What names the codec: the init segment, and in a stream without one a segment. An
    // advert, or the first seconds, may have no sound.
    for (const [i, s] of this.segments.entries()) {
      if (i > 2 && s.part === this.segments[i - 1]?.part) continue;
      if (s.init) await this.init(s.init);
      else await this.segment(i);
      if (this.codec) return this;
    }
    throw new SubbotError('no sound was found in the stream', 'no_audio_track');
  }

  /** The bytes of a segment, unlocked where the playlist names a key. */
  private async bytes({ uri, byteRange, key }: Piece): Promise<Uint8Array<ArrayBuffer>> {
    const locked = fetchRange(uri, byteRange, this.fetchFn);
    if (!key) return locked;
    const [k, data] = await Promise.all([
      once(this.keys, key.uri, async () => {
        const raw = await fetchRange(key.uri, null, this.fetchFn, 'key');
        return crypto.subtle.importKey('raw', raw, 'AES-CBC', false, ['decrypt']);
      }),
      locked,
    ]);
    const how = { name: 'AES-CBC', iv: key.iv };
    return new Uint8Array(await crypto.subtle.decrypt(how, k, data));
  }

  private init(from: Piece): Promise<Init> {
    return once(this.inits, `${from.uri}#${from.byteRange?.join('-') ?? ''}`, async () => {
      const bytes = await this.bytes(from);
      const moov = mp4.boxes(bytes).find((b) => b.type === 'moov');
      if (!moov) throw new SubbotError('the init segment has no moov', 'unsupported_container');
      const movie = mp4.parseMoov(bytes, moov);
      const track = mp4.pickAudio(movie, this.want);
      if (!this.codec && track?.codec) this.codec = track.codec;
      return { tracks: new Map(movie.tracks.map((t) => [t.id, t])), track };
    });
  }

  /** A segment's audio, at the film's times. */
  private segment(i: number): Promise<EncodedChunk[]> {
    return once(this.cache, i, async () => {
      const seg = this.segments[i] as Segment;
      if (seg.gap) return [];
      const bytes = await this.bytes(seg);
      const fragments = mp4.boxes(bytes).filter((b) => b.type === 'moof');
      const { chunks, format, at } =
        seg.init || fragments.length ? await this.fmp4(seg, bytes, fragments) : this.ts(seg, bytes);
      const ahead = at === null ? 0 : await this.clock(i, at);
      const film = (t: number) => t - ahead - TURN * Math.round((t - ahead - seg.start) / TURN);
      if (at !== null) this.place(i, film(at) - seg.start);
      if (!chunks.length) return chunks;
      const codec = this.other(format as AudioCodec);
      return chunks.map((c) => ({ ...c, ts: film(c.ts), ...(codec && { codec }) }));
    });
  }

  /** The format of a segment where it is not the stream's own, always the same object for one. */
  private other(format: AudioCodec): AudioCodec | undefined {
    const name = (c: AudioCodec) => [c.codec, c.sampleRate, c.channels, c.description].join();
    this.codec ??= format;
    if (name(format) === name(this.codec)) return undefined;
    if (!this.others.has(name(format))) this.others.set(name(format), format);
    return this.others.get(name(format));
  }

  private async fmp4(seg: Segment, bytes: Uint8Array, moofs: mp4.Box[]): Promise<Heard> {
    if (!seg.init)
      throw new SubbotError(
        'an fMP4 segment arrived with no init segment',
        'unsupported_container',
      );
    const { track, tracks } = await this.init(seg.init);
    const chunks: EncodedChunk[] = [];
    const room = mp4.roomIn(bytes);
    let at = Number.POSITIVE_INFINITY;
    for (const moof of moofs)
      for (const run of mp4.parseMoof(bytes, moof, tracks, seg.byteRange?.[0], room)) {
        const [of, first] = [tracks.get(run.trackId), run.samples[0]];
        if (of && first) at = Math.min(at, first.dts / of.timescale);
        if (!track || run.trackId !== track.id) continue;
        // Copied out: a frame is a view of its segment, which can hold the picture too.
        for (const c of mp4.chunksOf(run.samples, track, bytes))
          chunks.push({ ...c, data: c.data.slice() });
      }
    return { chunks, format: track?.codec ?? null, at: Number.isFinite(at) ? at : null };
  }

  /** Each segment of an HLS stream is self-contained: a fresh demuxer for each. */
  private ts({ start }: Segment, bytes: Uint8Array): Heard {
    const d = new TsDemuxer();
    const bare = d.bare(bytes)?.map((c) => ({ ...c, ts: c.ts + start }));
    const chunks = bare ?? d.push(bytes).concat(d.end());
    return { chunks, format: d.codec, at: d.first ?? chunks[0]?.ts ?? null };
  }

  /**
   * What to take off the times in segment `i`, the earliest of which is `at`. A manifest
   * tells; in a playlist a part starts where its first segment is put, whatever that says.
   */
  private async clock(i: number, at: number): Promise<number> {
    const { part, start } = this.segments[i] as Segment;
    const own = at - start;
    if (!this.ahead.has(part)) {
      const first = this.segments.findIndex((s) => s.part === part && !s.gap);
      if (first === i) this.ahead.set(part, Math.abs(own) < NEAR ? 0 : own);
      else if (Math.abs(own) < NEAR) return 0;
      else await this.segment(first).catch(() => {});
    }
    return this.ahead.get(part) ?? own;
  }

  /** Segment `i` is `late`. The lengths in a playlist are often rounded, and that adds up. */
  private place(i: number, late: number): void {
    const { part } = this.segments[i] as Segment;
    // By less than a second each. What is further off has another reason.
    const before = i - this.segments.findIndex((s) => s.part === part);
    if (Math.abs(late) > before + 1) return;
    for (const [j, s] of this.segments.entries())
      if (s.part === part && Math.abs(j - i) <= Math.abs(j - (s.by ?? Number.POSITIVE_INFINITY)))
        Object.assign(s, { late, by: i });
    const last = this.segments.at(-1) as Segment;
    this.duration = Math.max(this.duration, last.start + last.duration + (last.late ?? 0));
  }

  /** The segments that reach into any of `spans`. */
  private within(spans: Array<[number, number]>): number[] {
    return this.segments.flatMap((s, i) => {
      const next = this.segments[i + 1];
      const end = Math.max(at(s) + s.duration, next?.part === s.part ? at(next) : 0);
      return spans.some(([a, b]) => at(s) < b && end > a) ? [i] : [];
    });
  }

  async chunks(
    t0: number,
    t1: number,
    signal?: AbortSignal,
    whole?: boolean,
  ): Promise<EncodedChunk[]> {
    const read = (row: number[]) => readAll(row, (i) => this.segment(i), signal);
    const all = [...this.segments.keys()];
    const span = (s: Segment) => [at(s), at(s) + s.duration] as const;
    const near = whole ? all.slice(...nearest(this.segments.map(span), t0, t1)) : [];
    if (near.length) return (await read(near)).flat();
    let want: number[] = [];
    let got: EncodedChunk[][] = [];
    // What is heard can show that the window is in other segments than the ones listed there.
    for (;;) {
      const next = this.within([[t0 - 0.5, t1 + 0.5]]);
      if (next.join() === want.join()) break;
      want = next;
      got = await read(want);
    }
    return got.flat().filter((c) => c.ts < t1 && c.ts >= t0 - 0.5);
  }

  trim(keep: Array<[number, number]>): void {
    const kept = new Set(this.within(keep));
    for (const i of [...this.cache.keys()]) if (!kept.has(i)) this.cache.delete(i);
  }
}

// ---- opening -----------------------------------------------------------------------------

export async function openFile(r: Reader, want: Sound | undefined): Promise<Source> {
  const kind = sniff(await r.read(0, 1024));
  if (kind === 'mp4') return new Mp4Source(r).open(want);
  if (kind === 'mkv') {
    r.chunk = 1024 * 1024;
    return new MkvSource(r).open(want);
  }
  if (kind === 'ts') return new TsFileSource(r).open();
  if (kind === 'm3u8' || kind === 'mpd') {
    throw new SubbotError('a playlist has to be opened by URL', 'unsupported_container');
  }
  throw new SubbotError(
    'the media is not MP4, Matroska, WebM or MPEG-TS, which are the containers that can be read',
    'unsupported_container',
  );
}

export async function openUrl(
  url: string,
  want: Sound | undefined,
  fetchFn: Fetch,
): Promise<Source> {
  // A blob URL is a file the page chose. The Blob behind it slices without reading, so
  // it is read as one rather than through Range requests the URL may not answer.
  if (url.startsWith('blob:')) {
    const res = await fetchFn(url).catch(() => null);
    if (!res?.ok)
      throw new SubbotError(
        'a script feeds this video: pass the hls.js, dash.js or Shaka object that does, as `owner` next to the video, or the address of the stream as `source`',
        'audio_unreadable',
      );
    return openBlob(await res.blob(), want);
  }
  const path = url.split(/[?#]/)[0] ?? url;
  if (/\.m3u8$/i.test(path)) return new SegmentedSource('hls', fetchFn, want).openHls(url);
  if (/\.mpd$/i.test(path)) return new SegmentedSource('dash', fetchFn, want).openDash(url);
  const r = new Reader(fromUrl(url, fetchFn));
  const kind = sniff(await r.read(0, 1024));
  if (kind === 'm3u8') return new SegmentedSource('hls', fetchFn, want).openHls(url);
  if (kind === 'mpd') return new SegmentedSource('dash', fetchFn, want).openDash(url);
  return openFile(r, want);
}

export function openBlob(blob: Blob, want: Sound | undefined): Promise<Source> {
  return openFile(new Reader(fromBlob(blob)), want);
}

export { concat };
