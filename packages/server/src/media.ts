/** The sound of any file or address that ffmpeg reads. */
import { type ChildProcessByStdio, spawn } from 'node:child_process';
import type { Readable } from 'node:stream';
import { pickSound, RATE } from '@subtitledb/subbot/server';

export interface Film {
  source: string;
  /** In seconds, and 0 where nobody says. */
  duration: number;
  /** ffmpeg's number of the soundtrack that is listened to, and how many channels it has. */
  track: number;
  channels: number;
  /** How long after the start its sound begins, in seconds: in a recording often later. */
  late: number;
}

type Running = ChildProcessByStdio<null, Readable, Readable>;

/** `ffmpeg` or `ffprobe`. `over` is when it is gone, and has what it said if it went wrong. */
function run(
  name: 'ffmpeg' | 'ffprobe',
  args: string[],
  signal?: AbortSignal,
): { child: Running; over: Promise<void> } {
  const at = process.env[`${name.toUpperCase()}_PATH`] || name;
  const child = spawn(at, ['-v', 'error', ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    signal,
    windowsHide: true,
  });
  let said = '';
  child.stderr.on('data', (b) => {
    said = (said + b).slice(-1000);
  });
  let wrong: Error | undefined;
  child.on('error', (e: NodeJS.ErrnoException) => {
    wrong = e.code === 'ENOENT' ? new Error(`${at} is not installed`) : e;
  });
  const over = new Promise<void>((resolve, reject) => {
    child.on('close', (code, by) => {
      if (code === 0) return resolve();
      // It begins with the film as `named` below, and not as the caller wrote it.
      const why = said.trim().replace(/^file:/, '');
      reject(wrong ?? new Error(why || `${name} ended with ${code ?? by}`));
    });
  });
  // Whoever reads what it writes asks for it at the end.
  over.catch(() => {});
  return { child, over };
}

async function all({ child, over }: ReturnType<typeof run>): Promise<Buffer> {
  const out: Buffer[] = [];
  for await (const b of child.stdout) out.push(b);
  await over;
  return Buffer.concat(out);
}

interface Probed {
  streams?: Array<{
    index: number;
    channels: number;
    tags?: { language?: string; title?: string };
    disposition?: { default?: number; comment?: number; visual_impaired?: number };
  }>;
  format?: { duration?: string; start_time?: string };
}

const ASKED =
  'stream=index,channels:stream_tags=language,title:stream_disposition=default,comment,visual_impaired:format=duration,start_time';

/** ffmpeg takes what is before a colon for a protocol, in the name of a file too. */
const named = (media: string) => (/^[a-z][\w+.-]*:\/\//i.test(media) ? media : `file:${media}`);

/**
 * ffmpeg goes by what is in a file and not by its name, and one that is a list has it open
 * others. So a film is read as one of these, and as a stream too where it has an address or
 * the name of one. Only under its own name is a list for ffmpeg read as that.
 */
const FILMS =
  'aac,ac3,aiff,amr,ape,asf,au,av1,avi,caf,dsf,dss,dts,dtshd,dv,eac3,evc,flac,flv,g722,gsm,gxf,' +
  'h264,hevc,iff,ivf,loas,m4v,matroska,mlp,mov,mp3,mpc,mpc8,mpeg,mpegts,mpegvideo,mxf,nsv,nut,' +
  'nuv,obu,ogg,oma,pva,rm,swf,tak,truehd,tta,ty,vc1,vivo,voc,vvc,w64,wav,wtv,wv';
/** The lines of a stream are WebVTT, and it is not opened without them. */
const STREAMS = `${FILMS},hls,dash,webvtt,live_flv,rtsp,rtp`;
const input = (source: string): string[] => {
  const local = source.startsWith('file:');
  const name = local ? source : source.replace(/[?#].*/s, '');
  const stream = !local || /\.(m3u8?|mpd)$/i.test(name);
  const formats = /\.ffconcat$/i.test(name) ? `${STREAMS},concat` : stream ? STREAMS : FILMS;
  return ['-format_whitelist', formats, '-i', source];
};

/** Looks at a film, and picks the soundtrack in `language`, or else its default one. */
export async function open(media: string, language?: string, signal?: AbortSignal): Promise<Film> {
  const source = named(media);
  const args = ['-select_streams', 'a', '-show_entries', ASKED, '-of', 'json', ...input(source)];
  const probed: Probed = JSON.parse(String(await all(run('ffprobe', args, signal))));
  const { streams = [], format } = probed;
  // Nobody writes subtitles for a commentary or a description for the blind.
  const plain = streams.filter(
    ({ disposition: d, tags }) =>
      !d?.comment && !d?.visual_impaired && !/comment/i.test(tags?.title ?? ''),
  );
  const sound =
    (language && pickSound(plain, { lang: language }, ({ tags }) => ({ lang: tags?.language }))) ||
    (plain.find((s) => s.disposition?.default) ?? plain[0] ?? streams[0]);
  if (!sound) throw new Error(`${media} has no sound`);
  const only = ['-select_streams', String(sound.index), '-read_intervals', '%+#1'];
  const first = ['-show_entries', 'packet=pts_time', '-of', 'csv=p=0', ...input(source)];
  const begins = Number.parseFloat(String(await all(run('ffprobe', [...only, ...first], signal))));
  return {
    late: Math.max(0, begins - (Number(format?.start_time) || 0)) || 0,
    source,
    duration: Number(format?.duration) || 0,
    track: sound.index,
    channels: sound.channels,
  };
}

/** Mostly the centre, where a film has its talk: as SubBot's `downmix`. */
const FILM = 'pan=mono|c0=0.8333*FC+0.0833*FL+0.0833*FR,';

/**
 * One channel, and silence in a gap. The filter begins anew where the sound goes from stereo to
 * 5.1, as in recordings: with `fill` it puts silence there for all the time since `from`.
 */
const sound = (film: Film, from: number, seconds: number | undefined, fill: string): string[] => [
  '-nostdin',
  // Or sound that begins late is put at the start.
  ...['-dts_delta_threshold', '100000'],
  ...(from ? ['-ss', String(from)] : []),
  ...[...input(film.source), '-map', `0:${film.track}`],
  ...(seconds ? ['-t', String(seconds)] : []),
  ...['-af', `${film.channels > 4 ? FILM : ''}aresample=${RATE}:async=1${fill}`],
  ...['-ac', '1', '-f', 's16le', '-'],
];

const samples = (b: Buffer): Int16Array =>
  new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + (b.length & ~1)));

/** A stretch of a film's sound, or nothing where that changes to 5.1 in it. */
export async function read(
  film: Film,
  from: number,
  to: number,
  signal?: AbortSignal,
): Promise<Int16Array> {
  const args = sound(film, from, to - from, ':first_pts=0');
  const pcm = samples(await all(run('ffmpeg', args, signal)));
  return pcm.length > (to - from + 0.5) * RATE ? pcm.subarray(0, 0) : pcm;
}

/** All of a film's sound, or its first `seconds`, from the start on as it is asked for. */
export class Sound {
  private readonly ffmpeg: ReturnType<typeof run>;
  private readonly out: AsyncIterator<Buffer>;
  private held: Buffer;
  /** Where `held` begins, in bytes. */
  private from = 0;

  constructor(film: Film, seconds?: number) {
    this.held = Buffer.alloc(2 * Math.round(film.late * RATE));
    this.ffmpeg = run('ffmpeg', sound(film, 0, seconds, ''));
    this.out = this.ffmpeg.child.stdout[Symbol.asyncIterator]();
  }

  /** `seconds` from `at` on, or what is left. What comes before `at` is not kept. */
  async read(at: number, seconds: number): Promise<Int16Array> {
    const from = 2 * Math.round(at * RATE);
    const to = from + 2 * Math.round(seconds * RATE);
    const parts = [this.held.subarray(from - this.from)];
    let have = this.from + this.held.length;
    while (have < to) {
      const { value, done } = await this.out.next();
      if (done) {
        await this.ffmpeg.over;
        break;
      }
      parts.push(value);
      have += value.length;
    }
    this.held = Buffer.concat(parts);
    this.from = from;
    return samples(this.held.subarray(0, to - from));
  }

  /** Once this is done nothing has the film open, and it can be renamed. */
  async close(): Promise<void> {
    const { child, over } = this.ffmpeg;
    child.stdout.destroy();
    child.kill('SIGKILL');
    await over.catch(() => {});
  }
}
