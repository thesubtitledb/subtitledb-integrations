/**
 * The sound of a player that feeds the video itself, out of the very pieces it gives its
 * MediaSource: in any order, cut anywhere, with or without the picture in them. What has not
 * been given yet is waited for. Nothing is asked of the player, or of its host.
 */

import { SubbotError } from '../errors.js';
import { Intervals, type Span } from '../schedule.js';
import { concat, fromBytes, Reader } from './bytes.js';
import type { AudioCodec, EncodedChunk } from './codec.js';
import * as mkv from './ebml.js';
import * as mp4 from './mp4.js';
import type { Source } from './sources.js';

/** One thing a player did with its MediaSource. */
export type Piece =
  /** `offset`: what is added to the times in it. `fresh`: it does not go on where the last ended. */
  { buffer: number; data: ArrayBuffer; offset: number; fresh?: boolean } | { ended: true };

/** Pieces of sound this close are one. A film's own hole in it is not waited for. */
const SEAM = 1;
/** What a frame is taken to last where nothing says it. */
const FRAME = 0.02;
/**
 * A hole of up to this many seconds in a broadcast, between two pieces that came one after the
 * other, is not filled any more.
 */
const LOST = 30;
/** The most bytes of sound kept of a broadcast: half an hour or more. */
const MOST = 32e6;

type Take = (codec: AudioCodec, chunks: EncodedChunk[]) => void;
interface Parser {
  /** How many bytes at the start of `u8` are done with. */
  eat(u8: Uint8Array, offset: number): Promise<number> | number;
}

const MP4 = /^(ftyp|styp|moov|moof|sidx|emsg|prft|free|mdat)$/;
const WEBM: number[] = [mkv.EBML_ID.EBML, mkv.EBML_ID.Cluster];

const copy = (chunks: EncodedChunk[], offset: number): EncodedChunk[] =>
  chunks.map((c) => ({ ...c, ts: c.ts + offset, data: c.data.slice() }));

class Mp4Parser implements Parser {
  private track: mp4.Mp4Track | null = null;

  constructor(private readonly take: Take) {}

  eat(u8: Uint8Array, offset: number): number {
    let done = 0;
    /** Whose samples are in what follows it. */
    let moof: mp4.Box | null = null;
    for (const b of mp4.boxes(u8)) {
      if (b.start + b.size > u8.length) break;
      if (b.type === 'moov') {
        this.track = mp4.pickAudio(mp4.parseMoov(u8, b));
        if (this.track?.codec) this.take(this.track.codec, []);
      } else if (b.type === 'moof') moof = b;
      else if (b.type === 'mdat' && moof) {
        this.fragment(u8.subarray(moof.start, b.end), offset);
        moof = null;
      }
      if (!moof) done = b.end;
    }
    return done;
  }

  private fragment(u8: Uint8Array, offset: number): void {
    const { track } = this;
    const [moof] = mp4.boxes(u8);
    if (!track?.codec || !moof) return;
    for (const run of mp4.parseMoof(u8, moof, new Map([[track.id, track]])))
      if (run.trackId === track.id)
        this.take(track.codec, copy(mp4.chunksOf(run.samples, track, u8), offset));
  }
}

class WebmParser implements Parser {
  private header: mkv.MkvHeader | null = null;
  private track: mkv.MkvTrack | null = null;
  /** The bytes from the start up to the end of its tracks. */
  private head: Uint8Array[] = [];
  /** When the cluster it is in starts. */
  private time = 0;

  constructor(private readonly take: Take) {}

  async eat(u8: Uint8Array, offset: number): Promise<number> {
    const { EBML, Segment, Cluster, Timestamp, Tracks, SimpleBlock, BlockGroup } = mkv.EBML_ID;
    const got: EncodedChunk[] = [];
    let p = 0;
    for (;;) {
      const e = mkv.element(u8, p);
      if (!e || e.start > u8.length) break;
      // Those two are gone into: what is in them comes in pieces, and may have no end yet.
      const into = e.id === Segment || e.id === Cluster;
      const end = into ? e.start : e.start + e.size;
      if (end > u8.length || (!into && e.size === mkv.EBML_UNKNOWN)) break;
      if (e.id === EBML) {
        this.head = [];
        this.header = null;
      }
      if (!this.header && e.id !== Cluster) this.head.push(u8.slice(p, end));
      if (e.id === Tracks) {
        this.header = await mkv.readHeader(new Reader(fromBytes(concat(this.head))));
        this.track = this.header && mkv.pickAudio(this.header);
        if (this.track?.codec) this.take(this.track.codec, []);
      } else if (e.id === Timestamp) this.time = mkv.uint(u8, e);
      else if ((e.id === SimpleBlock || e.id === BlockGroup) && this.header && this.track) {
        const { blocks } = mkv.parseCluster(u8, { ...e, start: p, size: end - p });
        for (const b of blocks) b.time += this.time;
        got.push(...mkv.chunksOfCluster(this.header, this.track, { time: 0, blocks, end }));
      }
      p = end;
    }
    if (got.length && this.track?.codec) this.take(this.track.codec, copy(got, offset));
    return p;
  }
}

/** The bytes of one SourceBuffer, put together again. */
class Feed {
  private parser: Parser | null = null;
  private rest: Uint8Array = new Uint8Array(0);
  private lost = true;

  constructor(private readonly take: Take) {}

  async add(data: Uint8Array, offset: number, fresh: boolean): Promise<void> {
    if (fresh) this.lost = true;
    if (this.lost) {
      const type = String.fromCharCode(...data.subarray(4, 8));
      const id = mkv.vint(data, 0, true).value;
      if (MP4.test(type)) {
        if (!(this.parser instanceof Mp4Parser)) this.parser = new Mp4Parser(this.take);
      } else if (WEBM.includes(id)) {
        if (!(this.parser instanceof WebmParser)) this.parser = new WebmParser(this.take);
      }
      // The middle of something whose start is gone.
      else return;
      this.lost = false;
      this.rest = new Uint8Array(0);
    }
    const all = this.rest.length ? concat([this.rest, data]) : data;
    this.rest = new Uint8Array(0);
    try {
      this.rest = all.slice(await (this.parser as Parser).eat(all, offset));
    } catch (e) {
      // It goes on from the next start.
      this.lost = true;
      throw e;
    }
  }
}

interface Run {
  from: number;
  to: number;
  chunks: EncodedChunk[];
  size: number;
}

const sizeOf = (list: ReadonlyArray<{ size: number }>) => list.reduce((n, x) => n + x.size, 0);
const bytes = (chunks: EncodedChunk[]) => chunks.reduce((n, c) => n + c.data.length, 0);

export class FedSource implements Source {
  duration = 0;
  codec!: AudioCodec;
  readonly container = 'fed';
  private readonly feeds = new Map<number, Feed>();
  private readonly codecs = new Map<string, AudioCodec>();
  private runs: Run[] = [];
  private readonly has = new Intervals(SEAM);
  private ended = false;
  private waiting = new Set<() => void>();
  private work: Promise<unknown> = Promise.resolve();

  /** Where the last piece of each buffer ended, in a broadcast. */
  private readonly ends = new Map<number, number>();

  /** `onHas` is told which parts of the film there are, each time there is more. */
  constructor(
    private readonly onHas: (spans: Span[]) => void = () => {},
    private readonly live = false,
  ) {}

  /** Resolves once it is known what sound it is. */
  open(port: MessagePort): Promise<this> {
    return new Promise((resolve, reject) => {
      port.onmessage = ({ data }: MessageEvent<Piece>) => {
        this.work = this.work
          .then(() => this.add(data))
          .then(() => this.codec && resolve(this))
          .catch((e) => {
            console.warn('SubBot: a piece of sound could not be read', e);
            reject(new SubbotError(String(e?.message ?? e), 'audio_unreadable'));
          });
      };
      port.postMessage('go');
    });
  }

  async add(p: Piece): Promise<void> {
    if ('ended' in p) {
      this.ended = true;
      // Only now it is known how long a broadcast is.
      if (this.live) this.duration = this.has.spans.at(-1)?.[1] ?? 0;
    } else {
      if (this.live) {
        this.ended = false;
        this.duration = 0;
      }
      let feed = this.feeds.get(p.buffer);
      if (!feed) {
        feed = new Feed((codec, chunks) => this.take(codec, chunks, p.buffer));
        this.feeds.set(p.buffer, feed);
      }
      await feed.add(new Uint8Array(p.data), p.offset, p.fresh ?? false);
    }
    for (const wake of this.waiting) wake();
  }

  private take(said: AudioCodec, chunks: EncodedChunk[], buffer: number): void {
    const key = JSON.stringify({ ...said, description: Array.from(said.description ?? []) });
    const codec = this.codecs.get(key) ?? said;
    this.codecs.set(key, codec);
    this.codec ??= codec;
    const first = chunks[0];
    const last = chunks.at(-1);
    if (!first || !last) return;
    const from = first.ts;
    const to = last.ts + (last.dur || FRAME);
    // A part that is loaded again, maybe in another quality or language, takes the old one's place.
    const old = this.runs.flatMap((r) => {
      if (r.to <= from || r.from >= to) return [r];
      const left = r.chunks.filter((c) => c.ts < from - 0.001 || c.ts >= to - 0.001);
      return left.length ? [{ ...r, chunks: left, size: bytes(left) }] : [];
    });
    const size = bytes(chunks);
    this.runs = [...old, { from, to, chunks: chunks.map((c) => ({ ...c, codec })), size }];
    this.has.add(from, to);
    if (this.live) this.goOn(buffer, from, to);
    this.onHas(this.has.spans);
  }

  /** A broadcast goes on and on: a hole in it stays one, and the oldest of it goes. */
  private goOn(buffer: number, from: number, to: number): void {
    const end = this.ends.get(buffer) ?? from;
    if (from > end && from - end < LOST) this.has.add(end, from);
    this.ends.set(buffer, to);
    while (this.runs.length > 1 && sizeOf(this.runs) > MOST) {
      const old = this.runs.shift() as Run;
      this.has.remove(old.from, old.to);
    }
  }

  /** What was heard of a broadcast is let go of. It is still said to be there. */
  trim(keep: Span[]): void {
    if (!this.live) return;
    this.runs = this.runs.filter((r) => keep.some(([a, b]) => r.to > a && r.from < b));
  }

  private covers(t0: number, t1: number): boolean {
    const end = this.has.until(t0);
    const last = this.has.spans.at(-1)?.[1] ?? 0;
    return end >= t1 - SEAM / 4 || (this.ended && end >= last - SEAM / 4);
  }

  async chunks(t0: number, t1: number, signal?: AbortSignal): Promise<EncodedChunk[]> {
    signal?.throwIfAborted();
    while (!this.covers(t0, t1)) {
      await new Promise<void>((ok) => {
        const wake = () => {
          this.waiting.delete(wake);
          signal?.removeEventListener('abort', wake);
          ok();
        };
        this.waiting.add(wake);
        signal?.addEventListener('abort', wake);
      });
      signal?.throwIfAborted();
    }
    return this.runs
      .filter((r) => r.to > t0 && r.from < t1)
      .flatMap((r) => r.chunks)
      .filter((c) => c.ts + (c.dur || FRAME) > t0 && c.ts < t1)
      .sort((a, b) => a.ts - b.ts);
  }
}
