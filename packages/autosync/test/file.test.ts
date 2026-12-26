import { afterEach, describe, expect, it, vi } from 'vitest';
import { linesOf, readFile, retime, spoken } from '../src/file.js';

const SRT = '1\n00:00:01,000 --> 00:00:02,000\nHello\n';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a subtitle file as a page has it', () => {
  it('is an address, the text itself, a File or a track', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      asked.push(url);
      return url.includes('gone') ? new Response('', { status: 404 }) : new Response(SRT);
    });
    const track = { src: 'https://x.test/b?id=2', track: {} } as unknown as HTMLTrackElement;
    for (const file of ['https://x.test/a?id=1', SRT, new Blob([SRT]), track])
      expect(await readFile(file)).toEqual({ text: SRT, format: 'srt' });
    expect(asked).toEqual(['https://x.test/a?id=1', 'https://x.test/b?id=2']);
    await expect(readFile('https://x.test/gone.srt')).rejects.toThrow('answered 404');
    const page = await readFile(new Blob(['<html>']));
    expect(page.text).toBe('<html>');
    expect(() => linesOf(page)).toThrow('not an srt');
  });

  it('is not waited for without end', async () => {
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort(new Error('too late')));
    vi.stubGlobal('fetch', async (_: string, how: RequestInit) => how.signal?.throwIfAborted());
    await expect(readFile('https://x.test/a.srt')).rejects.toThrow('a.srt: too late');
  });

  it('counts the lines that somebody speaks', () => {
    const said = [
      'Hello',
      '[door slams]',
      '- (sighs)\n- What?',
      '♪ la la\nla ♪',
      '<i>Yes</i>',
      '(a) (b)',
    ];
    const text = said.map((t, i) => `${i}\n00:00:0${i},000 --> 00:00:0${i},900\n${t}\n`).join('\n');
    const spoken = linesOf({ text, format: 'srt' }).map(([from]) => from);
    expect(spoken).toEqual([0, 1, 2, 3, 4, 5]);
    const more = `${text}\n9\n00:00:09,000 --> 00:00:10,000\nNo.\n`;
    expect(linesOf({ text: more, format: 'srt' }).map(([from]) => from)).toEqual([0, 2, 4, 9]);
  });

  it('leaves out what nobody says, and puts the rest in order', () => {
    const cue = (from: string, to: string) => `00:00:${from},000 --> 00:${to},000\nx\n`;
    // On for half a minute, and one that stands after a later one.
    const text = [cue('01', '00:31'), cue('05', '00:06'), cue('03', '00:04')].join('\n');
    expect(linesOf({ text, format: 'srt' })).toEqual([
      [3, 4],
      [5, 6],
    ]);
  });

  it('has one line on at a time, however many cues draw it', () => {
    const cue = (start: number, end: number) => ({ start, end, text: 'x' });
    const sign = Array.from({ length: 100 }, (_, i) => cue(1000 + 40 * i, 1040 + 40 * i));
    const glow = [cue(1000, 5000), cue(1100, 5000)];
    const rolls = [cue(8000, 12_000), cue(10_000, 14_000)];
    expect(spoken([...sign, ...glow, ...rolls])).toEqual([
      [1, 5],
      [8, 10],
      [10, 14],
    ]);
  });
});

describe('retime', () => {
  const later = (a: number, b: number): [number, number] => [a + 1500, b + 1500];

  it.each([
    [
      'srt',
      '1\r\n00:00:01,000 --> 00:00:02,500\r\n<i>Hi, 10,5</i>\r\n\r\n2\r\n00:59:59,000 --> 00:59:59,900 X1:1\r\nB\r\n',
      '1\n00:00:02,500 --> 00:00:04,000\n<i>Hi, 10,5</i>\n\n2\n01:00:00,500 --> 01:00:01,400 X1:1\nB\n',
    ],
    [
      'vtt',
      'WEBVTT\n\nNOTE at 00:00:01.000\n\nSTYLE\n::cue { color: red }\n\na\n00:01.000 --> 59:59.000 line:80%\nHi <00:01.250>you\n',
      'WEBVTT\n\nNOTE at 00:00:01.000\n\nSTYLE\n::cue { color: red }\n\na\n00:02.500 --> 01:00:00.500 line:80%\nHi <00:02.750>you\n',
    ],
    [
      'ass',
      '[Events]\nFormat: Layer, Start, End, Style, Text\nDialogue: 0,0:00:01.25,0:00:03.00,Top,{\\k20}At 0:00:05.00, go\n',
      '[Events]\nFormat: Layer, Start, End, Style, Text\nDialogue: 0,0:00:02.75,0:00:04.50,Top,{\\k20}At 0:00:05.00, go\n',
    ],
    [
      'ssa',
      '[Events]\nFormat: Start, Style, End, Text\nDialogue: 0:00:01.25,Top,0:00:03.00,A\nComment: 0:00:01.25,Top,0:00:03.00,B',
      '[Events]\nFormat: Start, Style, End, Text\nDialogue: 0:00:02.75,Top,0:00:04.50,A\nComment: 0:00:01.25,Top,0:00:03.00,B',
    ],
  ])('moves the times of an %s file and nothing else in it', (format, text, right) => {
    expect(retime({ text, format }, later)).toBe(right);
  });

  it('moves the words of a line at the speed of the line', () => {
    const text = 'WEBVTT\n\n00:10.000 --> 00:12.000\nnever<00:10.500> gonna<00:11.000> give\n';
    const slower = retime({ text, format: 'vtt' }, (a, b) => [a * 2 - 5000, b * 2 - 5000]);
    expect(slower).toContain('00:15.000 --> 00:19.000\nnever<00:16.000> gonna<00:17.000> give');
  });

  /** Without the lines that start at 1 and at 3 s. */
  const some = (a: number, b: number): [number, number] | null =>
    a === 1000 || a === 3000 ? null : [a, b];

  it.each([
    [
      'with their numbers',
      'srt',
      '1\n00:00:01,000 --> 00:00:01,900\nA\na\n\n2\n00:00:02,000 --> 00:00:02,900\nB\n\n3\n00:00:03,000 --> 00:00:03,900\nC\n',
      '2\n00:00:02,000 --> 00:00:02,900\nB\n',
    ],
    [
      'where nothing stands between them',
      'srt',
      '00:00:01,000 --> 00:00:01,900\nA\n00:00:02,000 --> 00:00:02,900\nB\n00:00:03,000 --> 00:00:03,900\nC\n',
      '00:00:02,000 --> 00:00:02,900\nB\n',
    ],
    [
      'and not the head of a WebVTT file',
      'vtt',
      'WEBVTT\n00:01.000 --> 00:01.900\nA\n\nb\n00:02.000 --> 00:02.900\nB\n\nc\n00:03.000 --> 00:03.900\nC\n',
      'WEBVTT\n\nb\n00:02.000 --> 00:02.900\nB\n',
    ],
    [
      'of an ASS file',
      'ass',
      'Format: Layer, Start, End, Style, Text\nDialogue: 0,0:00:01.00,0:00:01.50,A,x\nDialogue: 0,0:00:02.00,0:00:02.50,A,y',
      'Format: Layer, Start, End, Style, Text\nDialogue: 0,0:00:02.00,0:00:02.50,A,y',
    ],
  ])('takes lines out %s', (_, format, text, right) => {
    expect(retime({ text, format }, some)).toBe(right);
  });
});
