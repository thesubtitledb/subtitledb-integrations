import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Film, open, read, Sound } from '../src/media.js';
import { dir, run } from './films.js';

/** With / on Windows too, or ffmpeg puts the parts of a stream where it was started. */
const make = (name: string, ...args: string[]) =>
  run('ffmpeg', ['-v', 'error', '-y', ...args, join(dir, name).replaceAll('\\', '/')]);

/** The seconds in which something is heard, as the film has them. */
const loud = (pcm: Int16Array) =>
  Array.from({ length: Math.round(pcm.length / 16000) }, (_, s) =>
    pcm.subarray(16000 * s + 4000, 16000 * s + 12000).some((x) => Math.abs(x) > 200) ? '#' : '.',
  ).join('');

/** All of it, asked for as the transcription does. */
async function whole(film: Film) {
  const sound = new Sound(film);
  let all = '';
  for (let at = 0; ; at += 5) {
    const pcm = await sound.read(at, 5);
    if (!pcm.length) break;
    all += loud(pcm);
  }
  await sound.close();
  return all;
}

describe('a list of other files', () => {
  it('is read under the name of a list and not under that of a film', async () => {
    await make('part.wav', '-f', 'lavfi', '-i', 'sine=d=3');
    const list = 'ffconcat version 1.0\nfile part.wav\nduration 3\n';
    await writeFile(join(dir, 'list.ffconcat'), list);
    expect(loud(await read(await open(join(dir, 'list.ffconcat')), 0, 3))).toBe('###');
    await writeFile(join(dir, 'list.mkv'), list);
    await expect(open(join(dir, 'list.mkv'))).rejects.toThrow(/whitelist/);
    const film = {
      source: `file:${join(dir, 'list.mkv')}`,
      duration: 3,
      track: 0,
      channels: 1,
      late: 0,
    };
    await expect(read(film, 0, 3)).rejects.toThrow(/whitelist/);
  });

  it('names films and streams, and nothing that ffmpeg would wait for', async () => {
    const session =
      'v=0\no=- 0 0 IN IP4 127.0.0.1\ns=x\nc=IN IP4 127.0.0.1\nt=0 0\nm=audio 18998 RTP/AVP 0\n';
    await writeFile(join(dir, 'a.sdp'), session);
    await writeFile(join(dir, 'wait.ffconcat'), 'ffconcat version 1.0\nfile a.sdp\n');
    await expect(open(join(dir, 'wait.ffconcat'))).rejects.toThrow(/Format not on whitelist/);
  });

  it('is read as a stream too', async () => {
    const hls = ['-c:a', 'aac', '-hls_time', '2'];
    await make('stream.m3u8', '-f', 'lavfi', '-i', 'sine=d=6', ...hls);
    expect(loud(await read(await open(join(dir, 'stream.m3u8')), 1, 5))).toBe('####');
  });
});

describe('an address', () => {
  const host = createServer(async (req, res) => {
    const { pathname } = new URL(req.url ?? '', 'http://x.test');
    const file = await readFile(join(dir, pathname)).catch(() => null);
    res.writeHead(file ? 200 : 404).end(file);
  });
  let at = '';
  beforeAll(async () => {
    await new Promise<void>((done) => host.listen(0, '127.0.0.1', done));
    at = `http://127.0.0.1:${(host.address() as AddressInfo).port}`;
  });
  afterAll(() => host.close());
  const tone = ['-f', 'lavfi', '-i', 'sine=d=6'];

  it('of a film or a stream is read, one with lines too', async () => {
    const aac = ['-c:a', 'aac'];
    await make('web.mkv', ...tone);
    await make('web.m3u8', ...tone, ...aac, '-hls_time', '2');
    await make('web.mpd', ...tone, ...aac);
    await writeFile(join(dir, 'lines.srt'), '1\n00:00:01,000 --> 00:00:03,000\nHello\n');
    const picture = ['-f', 'lavfi', '-i', 'color=black:s=64x64:r=5:d=6'];
    const groups = ['-var_stream_map', 'v:0,a:0,s:0,sgroup:subs', '-master_pl_name', 'all.m3u8'];
    const lines = ['-i', join(dir, 'lines.srt'), '-c:s', 'webvtt', ...groups];
    await make('part%v.m3u8', ...picture, ...tone, ...lines, ...aac, '-hls_time', '2');
    for (const name of ['web.mkv?key=1', 'web.m3u8?a=b.mkv', 'web.mpd', 'all.m3u8#t=1'])
      expect([name, loud(await read(await open(`${at}/${name}`), 1, 5))]).toEqual([name, '####']);
  });

  it('of a list of other files is not read under the name of a film', async () => {
    await make('other.wav', ...tone);
    await writeFile(join(dir, 'list.mp4'), 'ffconcat version 1.0\nfile other.wav\nduration 6\n');
    for (const end of ['', '?a=1', '?a=.ffconcat'])
      await expect(open(`${at}/list.mp4${end}`)).rejects.toThrow(/whitelist/);
  });
});

describe('a phone call, a dictation and an old clip', () => {
  it.each([
    ['call.g722', '-ar', '16000'],
    ['clip.swf', '-ar', '44100', '-c:a', 'mp3'],
  ])('are read: %s', async (name, ...how) => {
    await make(name, '-f', 'lavfi', '-i', 'sine=d=6', '-ac', '1', ...how);
    const film = await open(join(dir, name));
    expect(loud(await read(film, 1, 5))).toBe('####');
  });
});

describe('the sound of a recording', () => {
  it('is where it belongs when it begins after the picture', async () => {
    const picture = ['-f', 'lavfi', '-i', 'color=black:s=64x64:r=5:d=20'];
    const tone = ['-itsoffset', '12', '-f', 'lavfi', '-i', 'sine=d=6'];
    await make('late.ts', ...picture, ...tone, '-c:v', 'mpeg2video', '-c:a', 'ac3');
    const film = await open(join(dir, 'late.ts'));
    expect(loud(await read(film, 0, 18))).toBe('............######');
    expect(loud(await read(film, 10, 15))).toBe('..###');
    expect(await whole(film)).toBe('............######');
  });

  it('stays there when it goes from stereo to 5.1', async () => {
    const parts = [
      ['stereo', 'aevalsrc=if(lt(t\\,4)\\,0.2*sin(3000*t)\\,0)|0:d=8'],
      ['5.1', 'aevalsrc=0|0|if(gt(t\\,5)\\,0.2*sin(3000*t)\\,0)|0|0|0:c=5.1:d=8'],
    ];
    for (const [name = '', tone = ''] of parts)
      await make(`${name}.ac3`, '-f', 'lavfi', '-i', tone, '-c:a', 'ac3');
    const both = `concat:${parts.map(([name]) => join(dir, `${name}.ac3`)).join('|')}`;
    await make('change.ts', '-f', 'ac3', '-i', both, '-c', 'copy');
    const film = await open(join(dir, 'change.ts'));
    expect(await whole(film)).toBe('####.........###');
    // Where the change is nothing is told.
    expect(await read(film, 4, 12)).toHaveLength(0);
    expect(loud(await read(film, 10, 16))).toBe('...###');
  });
});
