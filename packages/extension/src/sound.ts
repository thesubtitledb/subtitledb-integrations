/**
 * A video's sound from its start, for naming the film by what is said in it. Read out of
 * the file where there is one, faster than it plays. A player that feeds the video itself
 * (a blob: address) has no file to read, so there the sound is taken as it plays.
 */
import { AudioWorker, type Spawn } from '@subtitledb/subbot';
import { RATE } from '@subtitledb/subbot/server';
import { processor } from './capture.js';

export interface Heard {
  /** Where it starts, in seconds of the video. */
  at: number;
  pcm: Int16Array;
  /** Nothing comes after it. */
  last: boolean;
}

export interface Sound {
  /** `size` seconds from `at` on, or from where the viewer has moved to. Null at the end. */
  read(at: number, size: number): Promise<Heard | null>;
  close(): void;
}

export async function fromFile(url: string, spawn: Spawn): Promise<Sound> {
  const w = new AudioWorker(spawn, () => {});
  const kind = /\.m3u8(\?|$)/i.test(url) ? 'hls' : /\.mpd(\?|$)/i.test(url) ? 'dash' : 'url';
  try {
    await w.open({ kind, url });
  } catch (err) {
    w.terminate();
    throw err;
  }
  return {
    async read(at, size) {
      const { pcm, t0 } = await w.read(at, at + size);
      if (!pcm.length) return null;
      return { at: t0, pcm, last: pcm.length < (size - 0.5) * RATE };
    },
    close: () => w.terminate(),
  };
}

/** A jump of more than this is the viewer's, or a stall: what follows is another stretch. */
const JUMP = 0.5;

/**
 * As it plays. A track processor rather than an AudioContext, which a page nobody has
 * clicked in may not run. Muting the video changes nothing here. A video that plays faster
 * without its pitch kept gives the same sound in fewer samples: the rate is lower by as much.
 */
export function fromPlayer(video: HTMLVideoElement): Sound {
  const Reader = processor();
  const track = video.captureStream().getAudioTracks()[0];
  if (!Reader || !track) throw new Error('no sound');
  const reader = new Reader({ track }).readable.getReader();
  let parts: Float32Array[] = [];
  let have = 0;
  let rate = 48_000;
  /** Where `parts` starts in the video. */
  let from = 0;
  let over = false;
  let wake = () => {};
  const stop = () => {
    over = true;
    wake();
  };
  video.addEventListener('ended', stop);

  void (async () => {
    for (;;) {
      const { value: f, done } = await reader.read();
      if (done || over) {
        f?.close();
        return stop();
      }
      const n = f.numberOfFrames;
      const mono = new Float32Array(n);
      const plane = new Float32Array(n);
      for (let c = 0; c < f.numberOfChannels; c++) {
        f.copyTo(plane, { planeIndex: c, format: 'f32-planar' });
        for (let i = 0; i < n; i++)
          mono[i] = (mono[i] as number) + (plane[i] as number) / f.numberOfChannels;
      }
      const speed = video.playbackRate || 1;
      const real = f.sampleRate / speed;
      f.close();
      if (video.paused || video.seeking) continue;
      const now = video.currentTime - n / real;
      if (!have || real !== rate || Math.abs(now - (from + have / rate)) > JUMP * speed) {
        rate = real;
        parts = [];
        have = 0;
        from = Math.max(0, now);
      }
      parts.push(mono);
      have += n;
      wake();
    }
  })().catch(stop);

  return {
    async read(at, size) {
      const start = () => Math.max(0, Math.round((at - from) * rate));
      // Moved away: `at` is not in this stretch, and its own start is what there is.
      const inside = () => at >= from - JUMP && at <= from + have / rate + JUMP;
      while (!over && (inside() ? have - start() : have) < size * rate) {
        await new Promise<void>((ok) => {
          wake = ok;
        });
      }
      const all = new Float32Array(have);
      let k = 0;
      for (const p of parts) {
        all.set(p, k);
        k += p.length;
      }
      const skip = inside() ? Math.min(start(), have) : 0;
      const n = Math.min(have - skip, Math.round(size * rate));
      if (n < rate / 2) return null;
      const got = { at: from + skip / rate, last: over };
      // What was read before is not needed again.
      parts = [all.subarray(skip)];
      have -= skip;
      from = got.at;
      return { ...got, pcm: await toModelRate(all.subarray(skip, skip + n), rate) };
    },
    close() {
      stop();
      video.removeEventListener('ended', stop);
      void reader.cancel().catch(() => {});
      track.stop();
    },
  };
}

async function toModelRate(sound: Float32Array, rate: number): Promise<Int16Array> {
  const ctx = new OfflineAudioContext(1, Math.round((sound.length * RATE) / rate), RATE);
  const buffer = ctx.createBuffer(1, sound.length, rate);
  buffer.getChannelData(0).set(sound);
  const from = ctx.createBufferSource();
  from.buffer = buffer;
  from.connect(ctx.destination);
  from.start();
  const out = (await ctx.startRendering()).getChannelData(0);
  return Int16Array.from(out, (v) => Math.round(Math.max(-1, Math.min(1, v)) * 32767));
}
