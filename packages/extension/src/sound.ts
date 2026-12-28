/**
 * A video's sound from its start, for naming the film by what is said in it. Read out of
 * the file where there is one, faster than it plays. A player that feeds the video itself
 * (a blob: address) has no file to read, so there the sound is taken as it plays.
 */
import { AudioWorker, type Spawn } from '@subtitledb/subbot';
import { downmix, RATE } from '@subtitledb/subbot/server';
import { processor } from './capture.js';

export interface Heard {
  /** Where it starts, in seconds of the video. */
  at: number;
  pcm: Int16Array;
  /** Nothing comes after it. */
  last: boolean;
}

type Speaks = (pcm: Int16Array, at: number) => Promise<Array<[number, number]>>;

export interface Sound {
  /** `size` seconds from `at` on, or from where the viewer has moved to. Null at the end. */
  read(at: number, size: number): Promise<Heard | null>;
  /** Where somebody speaks next, from `at` on, for a sound that takes time to be heard. */
  skip?(at: number, to: number, speaks: Speaks): Promise<number>;
  /** Goes to another place in the film. */
  seek?(at: number): void;
  close(): void;
}

/** With `length`, only a film as long as that. */
export async function fromFile(url: string, spawn: Spawn, length?: number): Promise<Sound> {
  const w = new AudioWorker(spawn, () => {});
  const kind = /\.m3u8(\?|$)/i.test(url) ? 'hls' : /\.mpd(\?|$)/i.test(url) ? 'dash' : 'url';
  try {
    const { duration } = await w.open({ kind, url });
    if (length && Math.abs(duration - length) > 2) throw new Error('another film');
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

/**
 * How fast a player is played to be listened to. Without its pitch kept, its sound loses what
 * is above 24 kHz over the speed. At 4 the words are as good as ever, and at 8 a quarter of them
 * goes wrong. Where somebody speaks is still heard at 8 as well as at 1, and nearly so at 16.
 */
const WORDS = 4;
const SPEECH = 16;
/** How much of the film is listened to at a time for speech, and how far before it to begin. */
const LOOK = 10;
const BEFORE = 6;

/** A jump of more than this is the viewer's, or a stall: what follows is another stretch. */
const JUMP = 0.5;

/**
 * As it plays. A track processor rather than an AudioContext, which a page nobody has
 * clicked in may not run. Muting the video changes nothing here. A video that plays faster
 * without its pitch kept gives the same sound in fewer samples: the rate is lower by as much.
 */
export function fromPlayer(video: HTMLVideoElement, speed = WORDS): Sound {
  const Reader = processor();
  const track = video.captureStream().getAudioTracks()[0];
  if (!Reader || !track) throw new Error('no sound');
  const reader = new Reader({ track }).readable.getReader();
  let parts: Float32Array[] = [];
  let have = 0;
  let rate = 48_000;
  /** Where `parts` starts in the video. */
  let from = 0;
  /** On its way to another place. */
  let going = false;
  /** Where it came to, until sound comes from there. */
  let sent: number | null = null;
  /** How far what is heard is before the time the player gives, in seconds at 1x. */
  let lead = 0;
  /** Silent pieces, until it is known whether they are the film's. */
  let held: Float32Array[] = [];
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
      const planes = Array.from({ length: f.numberOfChannels }, (_, planeIndex) => {
        const plane = new Float32Array(n);
        f.copyTo(plane, { planeIndex, format: 'f32-planar' });
        return plane;
      });
      const mono = downmix(planes, CENTRE);
      const fast = video.playbackRate || 1;
      const real = f.sampleRate / fast;
      f.close();
      if (video.paused || video.seeking || going) continue;
      const now = video.currentTime - n / real;
      if (!have || real !== rate || Math.abs(now - (from + have / rate)) > JUMP * fast) {
        rate = real;
        parts = [];
        have = 0;
        // The first sound after going somewhere is the one from there. The time the player gives
        // is behind what is heard by a tenth of a second or so, times the speed.
        from = sent !== null && Math.abs(now - sent) < JUMP * fast ? sent : Math.max(0, now);
        sent = null;
        held = [];
      }
      // A player that has to wait for more of the film gives out silence, which is no part of it.
      if (have && mono.every((x) => x === 0)) {
        if (video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) continue;
        held.push(mono);
        if (held.length < SILENT) continue;
      } else {
        held.push(mono);
        const silent = held.reduce((k, p) => k + p.length, -n);
        const ahead = (from + (have + silent) / rate - now) / fast;
        if (ahead < lead - CAUGHT_UP) held = [mono];
      }
      for (const p of held) {
        parts.push(p);
        have += p.length;
      }
      held = [];
      lead = (from + (have - n) / rate - now) / fast;
      wake();
    }
  })().catch(stop);

  /** Plays on from `at`, that fast. */
  const go = (at: number, fast: number) => {
    going = true;
    video.playbackRate = fast;
    // Not every player goes where it is sent: some begin at a picture before that.
    const there = () => {
      going = false;
      sent = video.currentTime;
    };
    video.addEventListener('seeked', there, { once: true });
    video.currentTime = at;
    parts = [];
    have = 0;
    from = at;
  };
  video.playbackRate = speed;

  return {
    async skip(at, to, speaks) {
      go(at, SPEECH);
      for (let t = at; t < to; ) {
        const got = await this.read(t, LOOK);
        if (!got) return to;
        const [first] = await speaks(got.pcm, got.at);
        if (first) {
          const back = Math.max(at, got.at - BEFORE, first[0] - BEFORE);
          go(back, speed);
          return back;
        }
        if (got.last) return to;
        t = got.at + LOOK;
      }
      return to;
    },
    seek: (at) => go(at, speed),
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

/** After a stall the player's time catches up with the sound by more than this, in seconds. */
const CAUGHT_UP = 0.015;
/** So many silent pieces in a row are the film's own. */
const SILENT = 10;

/** Where a player gives the centre of surround sound, which has the voices. */
const CENTRE = 2;

/** The lowest rate a buffer may have. */
const MIN_RATE = 3000;

async function toModelRate(sound: Float32Array, rate: number): Promise<Int16Array> {
  const ctx = new OfflineAudioContext(1, Math.round((sound.length * RATE) / rate), RATE);
  // Below that it is given as a faster one, and played as much slower.
  const k = Math.max(1, MIN_RATE / rate);
  const buffer = ctx.createBuffer(1, sound.length, rate * k);
  buffer.getChannelData(0).set(sound);
  const from = ctx.createBufferSource();
  from.buffer = buffer;
  from.playbackRate.value = 1 / k;
  from.connect(ctx.destination);
  from.start();
  const out = (await ctx.startRendering()).getChannelData(0);
  return Int16Array.from(out, (v) => Math.round(Math.max(-1, Math.min(1, v)) * 32767));
}
