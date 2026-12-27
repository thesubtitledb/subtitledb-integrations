import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type Film, open, read, Sound } from '../src/media.js';
import { dir, run } from './films.js';

const make = (name: string, ...args: string[]) =>
  run('ffmpeg', ['-v', 'error', '-y', ...args, join(dir, name)]);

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
