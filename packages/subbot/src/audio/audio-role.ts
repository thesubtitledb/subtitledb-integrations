/**
 * The audio role of the worker: open the source, answer windows of 16 kHz PCM.
 *
 * Demuxing and the WebCodecs decode both live here so the page's thread never holds
 * a sample table or a cluster. A window is decoded from a short lead-in so the
 * codec's overlap has something to overlap, and the lead-in is trimmed off.
 */
import type { FromAudio, ToAudio, Wanted } from '../asr/protocol.js';
import { SubbotError } from '../errors.js';
import { type Fetch, partOnly } from './bytes.js';
import type { AudioCodec, EncodedChunk } from './codec.js';
import { canDecode, hasWebCodecs, joined, type Pcm, PcmDecoder, runs } from './decode.js';
import { openBlob, openUrl, SegmentedSource, type Source } from './sources.js';

type Post = (m: FromAudio, transfer?: Transferable[]) => void;

/** Frames before the window that the decoder sees and the caller does not. */
const LEAD_IN = 0.25;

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

  /** Windows are decoded one at a time: the decoder is one instance, and two in flight would
   * hand each other's samples back. */
  private decoding: Promise<unknown> = Promise.resolve();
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
      const code = err instanceof SubbotError ? err.code : 'audio_unreadable';
      this.post({
        type: 'error',
        id,
        message: err instanceof Error ? err.message : String(err),
        code,
      });
    }
  }

  private async init({
    source: spec,
    language,
    ask,
  }: Extract<ToAudio, { type: 'init' }>): Promise<void> {
    // fetch is a method of the global: handed over bare and called as a property of
    // a source it throws "Illegal invocation". A wrapper keeps the receiver.
    const fetchFn: Fetch = async (url, init, what) => {
      const res = await (ask ? this.ask(url, init, what) : fetch(url, init));
      if (spec.parts && new Headers(init?.headers).has('range')) await partOnly(res);
      return res;
    };
    if (spec.kind === 'blob') this.source = await openBlob(spec.blob, language);
    else if (spec.kind === 'url') this.source = await openUrl(spec.url, language, fetchFn);
    else if (spec.kind === 'hls')
      this.source = await new SegmentedSource('hls', fetchFn, language).openHls(spec.url);
    else this.source = await new SegmentedSource('dash', fetchFn, language).openDash(spec.url);
    const { duration, codec, container } = this.source;
    await this.check(codec);
    this.post({ type: 'opened', duration, codec, container });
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
  private async decode(chunks: EncodedChunk[], main: AudioCodec, from: number): Promise<Pcm> {
    const parts: Pcm[] = [];
    for (const run of runs(chunks)) {
      const d = await this.decoderFor(run[0]?.codec ?? main);
      if (d) parts.push(await d.decode(run, from));
    }
    return joined(parts, from);
  }

  private async read(id: number, t0: number, t1: number, whole?: boolean): Promise<void> {
    const s = this.source;
    if (!s) throw new SubbotError('read before open', 'no_source');
    const stop = new AbortController();
    this.reading.set(id, stop);
    try {
      // Two windows fetch side by side: the one a viewer waits for is not held up by the other.
      const chunks = await s.chunks(Math.max(0, t0 - LEAD_IN), t1, stop.signal, whole);
      const run = () => {
        stop.signal.throwIfAborted();
        return this.decode(chunks, s.codec, whole ? (chunks[0]?.ts ?? t0) : t0);
      };
      const decoded = this.decoding.then(run, run);
      this.decoding = decoded;
      const { t0: at, pcm } = await decoded;
      this.post({ type: 'pcm', id, t0: at, pcm, duration: s.duration }, [pcm.buffer]);
    } finally {
      this.reading.delete(id);
    }
  }
}
