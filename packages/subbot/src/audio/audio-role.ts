/**
 * The audio role of the worker: open the source, answer windows of 16 kHz PCM.
 *
 * Demuxing and the WebCodecs decode both live here so the page's thread never holds
 * a sample table or a cluster. A window is decoded from a short lead-in so the
 * codec's overlap has something to overlap, and the lead-in is trimmed off.
 */
import type { FromAudio, ToAudio, Wanted } from '../asr/protocol.js';
import { SubbotError } from '../errors.js';
import { limitedFetch } from '../silence.js';
import { type Fetch, partOnly } from './bytes.js';
import type { AudioCodec, EncodedChunk } from './codec.js';
import {
  type Clock,
  canDecode,
  hasWebCodecs,
  joined,
  type Pcm,
  PcmDecoder,
  runs,
} from './decode.js';
import { FedSource } from './fed.js';
import { RATE } from './resample.js';
import { openBlob, openUrl, SegmentedSource, type Source } from './sources.js';

type Post = (m: FromAudio, transfer?: Transferable[]) => void;

/** Seconds before and after a piece that the decoder sees and the caller does not. */
const LEAD_IN = 0.25;
const LEAD_OUT = 0.1;
/** Seconds decoded in one go. Windows take turns at it: the one a viewer waits for is soon in. */
const PIECE = 4;
/** Seconds kept of a stretch, and how many stretches are: 6 MB at most. */
const KEEP = 60;
const STRETCHES = 3;
/** Seconds before and after what was asked for that `whole` can come with. */
const AROUND = 60;

/** Decoded sound, which grows at its end: a window that starts in it goes on with it. */
interface Stretch extends Pcm {
  clock: Clock;
}

const endOf = ({ t0, pcm }: Pcm): number => t0 + pcm.length / RATE;

export class AudioRole {
  private source: Source | null = null;
  /** One for each format in the source. Null: the browser has none for it. */
  private readonly decoders = new Map<AudioCodec, PcmDecoder | null>();
  /** Requests the page is making for this worker, by number. */
  private readonly asked = new Map<
    number,
    { resolve: (r: Response) => void; reject: (e: unknown) => void }
  >();
  private asks = 0;

  constructor(private readonly post: Post) {}

  /** Pieces are decoded one at a time: the decoder is one instance, and two in flight would
   * hand each other's samples back. */
  private decoding: Promise<unknown> = Promise.resolve();
  /** The one used last comes last. */
  private stretches: Stretch[] = [];
  private readonly reading = new Map<number, AbortController>();

  async handle(m: ToAudio): Promise<void> {
    try {
      if (m.type === 'init') await this.init(m);
      else if (m.type === 'read') await this.read(m.id, m.t0, m.t1, m.whole);
      else if (m.type === 'cancel') this.reading.get(m.id)?.abort();
      else if (m.type === 'fetched') this.fetched(m);
      else if (m.type === 'trim') this.source?.trim?.(m.keep);
    } catch (err) {
      const id = 'id' in m ? m.id : undefined;
      const other = (err as Error)?.name === 'AbortError' ? 'aborted' : 'audio_unreadable';
      const code = err instanceof SubbotError ? err.code : other;
      this.post({
        type: 'error',
        id,
        message: err instanceof Error ? err.message : String(err),
        code,
      });
    }
  }

  private async init({ source: spec, ask }: Extract<ToAudio, { type: 'init' }>): Promise<void> {
    // fetch is a method of the global: handed over bare and called as a property of
    // a source it throws "Illegal invocation". A wrapper keeps the receiver.
    /** Hosts that let no page have what they send. */
    const closed = new Set<string>();
    const first: Fetch = async (url, init, what) => {
      const host = /^\w+:\/\/[^/]*/.exec(url)?.[0] ?? '';
      if (!closed.has(host)) {
        const res = await this.ask(url, init, what).catch(() => null);
        if (res && res.status !== 401 && res.status !== 403) return res;
        closed.add(host);
      }
      return limitedFetch(url, init);
    };
    const get: Fetch =
      ask === 'first' ? first : ask ? this.ask.bind(this) : (url, init) => limitedFetch(url, init);
    const fetchFn: Fetch = async (url, init, what) => {
      const res = await get(url, init, what);
      if (spec.parts && new Headers(init?.headers).has('range')) await partOnly(res);
      return res;
    };
    if (spec.kind === 'blob') this.source = await openBlob(spec.blob, spec.sound);
    else if (spec.kind === 'url') this.source = await openUrl(spec.url, spec.sound, fetchFn);
    else if (spec.kind === 'fed')
      this.source = await new FedSource(
        (spans) => this.post({ type: 'has', spans }),
        spec.live,
      ).open(spec.port);
    else if (spec.kind === 'hls')
      this.source = await new SegmentedSource('hls', fetchFn, spec.sound).openHls(spec.url);
    else this.source = await new SegmentedSource('dash', fetchFn, spec.sound).openDash(spec.url);
    const { duration, codec, container, sound = '' } = this.source;
    await this.check(codec);
    this.post({ type: 'opened', duration, codec, container, sound });
  }

  /** `fetch`, made by the page. */
  private ask(url: string, init?: RequestInit, what: Wanted = 'media'): Promise<Response> {
    const n = ++this.asks;
    const r = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init?.headers).get('range') ?? '');
    return new Promise((resolve, reject) => {
      this.asked.set(n, { resolve, reject });
      const range: [number, number] | null = r && [Number(r[1]), Number(r[2]) + 1];
      this.post({ type: 'fetch', n, url, range, what });
    });
  }

  private fetched(m: Extract<ToAudio, { type: 'fetched' }>): void {
    const who = this.asked.get(m.n);
    this.asked.delete(m.n);
    try {
      if (!m.answer) throw new SubbotError(m.message, 'audio_unreadable');
      const { body, url = '' } = m.answer;
      const r = new Response(body, m.answer);
      who?.resolve(Object.defineProperty(r, 'url', { value: url }));
    } catch (e) {
      who?.reject(e);
    }
  }

  private async check(codec: AudioCodec): Promise<void> {
    if (!hasWebCodecs()) {
      throw new SubbotError('this browser has no WebCodecs audio decoder', 'no_webcodecs');
    }
    if (!(await this.decoderFor(codec))) {
      throw new SubbotError(
        codec.codec === 'enca'
          ? 'the audio is encrypted'
          : `this browser cannot decode ${codec.codec} (${codec.kind}) audio`,
        'unsupported_codec',
      );
    }
  }

  private async decoderFor(codec: AudioCodec): Promise<PcmDecoder | null> {
    let d = this.decoders.get(codec);
    if (d === undefined) {
      d = (await canDecode(codec)) ? new PcmDecoder(codec) : null;
      this.decoders.set(codec, d);
    }
    return d;
  }

  /** What the browser cannot play in a film it can, an advert say, is a silence. */
  private async decode(
    chunks: EncodedChunk[],
    main: AudioCodec,
    from: number,
    clock: Clock,
  ): Promise<Pcm> {
    const parts: Pcm[] = [];
    for (const run of runs(chunks)) {
      const d = await this.decoderFor(run[0]?.codec ?? main);
      if (d) parts.push(await d.decode(run, from, clock));
    }
    return joined(parts, from);
  }

  private async read(id: number, t0: number, t1: number, whole?: boolean): Promise<void> {
    const s = this.source;
    if (!s) throw new SubbotError('read before open', 'no_source');
    const stop = new AbortController();
    this.reading.set(id, stop);
    try {
      const got = await this.sound(s, t0, t1, stop.signal, whole);
      const { duration } = s;
      this.post({ type: 'pcm', id, ...got, duration }, [got.pcm.buffer]);
    } finally {
      this.reading.delete(id);
    }
  }

  /** What there is from `t0` to `t1`, or `whole`: all that comes with that. */
  private async sound(
    s: Source,
    t0: number,
    t1: number,
    signal: AbortSignal,
    whole?: boolean,
  ): Promise<Pcm> {
    let on = this.stretch(t0, whole);
    const from = endOf(on);
    if (from < t1) {
      // Two windows fetch side by side: the one a viewer waits for is not held up by the other.
      const chunks = await s.chunks(Math.max(0, from - LEAD_IN), t1 + LEAD_OUT, signal, whole);
      if (whole && chunks[0]) {
        // From its start to its end, unless a time in it is far off.
        const end = (chunks[chunks.length - 1] as EncodedChunk).ts + 1;
        t0 = Math.max(chunks[0].ts, Math.min(t0, end) - AROUND);
        t1 = Math.min(end, Math.max(t0, t1) + AROUND);
        on = this.stretch(t0, whole);
      }
      const more = () => {
        signal.throwIfAborted();
        return this.more(on, chunks, s.codec, t0, t1);
      };
      for (let all = false; !all; ) {
        const piece = this.decoding.then(more, more);
        this.decoding = piece;
        all = !(await piece);
      }
      // Others may have gone on with it for so long that this one's start was let go of.
      if (on.t0 > t0) return this.sound(s, t0, t1, signal);
    }
    const at = (t: number) => Math.round((t - on.t0) * RATE);
    return { t0, pcm: on.pcm.slice(at(t0), at(t1)) };
  }

  /** The stretch that a window from `t0` on is in: one there is, or a new one, which `fresh` is. */
  private stretch(t0: number, fresh?: boolean): Stretch {
    const has = (x: Pcm) => !fresh && x.t0 <= t0 && t0 - endOf(x) < LEAD_IN;
    const on = this.stretches.find(has) ?? { t0, pcm: new Int16Array(0), clock: new Map() };
    this.stretches = [...this.stretches.filter((x) => x !== on), on].slice(-STRETCHES);
    return on;
  }

  /**
   * Decodes the next piece of a stretch, for a window from `t0` to `t1`. False when it is
   * there up to `t1`, or ends before.
   */
  private async more(
    on: Stretch,
    chunks: EncodedChunk[],
    main: AudioCodec,
    t0: number,
    t1: number,
  ): Promise<boolean> {
    const from = endOf(on);
    if (t1 - from < 1 / RATE || !chunks.some((c) => c.ts >= from)) return false;
    const to = Math.min(t1, from + PIECE);
    const near = chunks.filter((c) => c.ts >= from - LEAD_IN && c.ts < to + LEAD_OUT);
    const got = await this.decode(near, main, from, on.clock);
    const skip = Math.round((got.t0 - from) * RATE);
    // Where nothing is and something comes after it is a silence. Else it is the end.
    const full = Math.round((to - from) * RATE);
    const n = chunks.some((c) => c.ts >= to) ? full : Math.min(full, skip + got.pcm.length);
    // What is let go of is never the window's own.
    const old = Math.min(on.pcm.length + n - KEEP * RATE, Math.round((t0 - on.t0) * RATE));
    const kept = on.pcm.subarray(Math.max(0, old));
    const pcm = new Int16Array(kept.length + n);
    pcm.set(kept);
    if (skip < n) pcm.set(got.pcm.subarray(0, n - skip), kept.length + skip);
    on.t0 += (on.pcm.length - kept.length) / RATE;
    on.pcm = pcm;
    return n === full && to < t1;
  }
}
