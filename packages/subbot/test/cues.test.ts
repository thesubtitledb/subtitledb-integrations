import { describe, expect, it } from 'vitest';
import {
  type Cue,
  CueStore,
  held,
  isJunk,
  looped,
  type Segment,
  segmentsToCues,
  trimToSpeech,
} from '../src/cues.js';
import { cuesToVtt, formatTimestamp } from '../src/vtt.js';

const seg = (t0: number, t1: number, text: string, extra: Partial<Segment> = {}): Segment => ({
  t0,
  t1,
  text,
  nsp: 0.1,
  p: 0.9,
  ...extra,
});

describe('segmentsToCues', () => {
  it('drops silence, junk and repeats', () => {
    const cues = segmentsToCues(
      [
        seg(0, 2, ' Hello there. '),
        seg(2, 4, 'hello there.'),
        seg(4, 6, '(music)', { nsp: 0.9, p: 0.3 }),
        seg(6, 8, 'Thank you for watching.'),
        seg(8, 10, '♪'),
        seg(10, 12, 'Yes yes yes yes yes yes yes.'),
        seg(12, 14, 'You are lucky. You are lucky.'),
      ],
      'live',
      0,
      14,
    );
    expect(cues.map((c) => c.text)).toEqual(['Hello there.', 'Yes.', 'You are lucky.']);
    expect(isJunk('[BLANK_AUDIO]')).toBe(true);
    expect(isJunk('Subtitles by the Amara.org community')).toBe(true);
    expect(isJunk('We go now.')).toBe(false);
  });

  it('clamps to the window and keeps a minimum duration', () => {
    const cues = segmentsToCues([seg(-1, 0.1, 'Early.'), seg(5, 5, 'Blip.')], 'live', 0, 6);
    expect(cues[0]).toMatchObject({ start: 0, text: 'Early.' });
    expect(cues[0]?.end).toBeCloseTo(0.6, 5);
    expect(cues[1]).toMatchObject({ start: 5, end: 5.6 });
  });

  it('splits a long line into readable pieces timed by tokens', () => {
    const text =
      'This is a very long line of dialogue that no viewer could read in one go on screen at all really';
    const tokens = text.split(' ').map((w, i, all) => ({
      text: i === 0 ? w : ` ${w}`,
      t0: (i / all.length) * 6,
      t1: ((i + 1) / all.length) * 6,
      p: 0.9,
    }));
    const cues = segmentsToCues([seg(0, 6, text, { tokens })], 'quality', 0, 6);
    expect(cues.length).toBeGreaterThanOrEqual(2);
    expect(cues.every((c) => c.text.length <= 84)).toBe(true);
    expect(cues.map((c) => c.text).join(' ')).toBe(text);
    expect(cues[0]?.end).toBeGreaterThan(1);
    expect(cues[0]?.end).toBeLessThan(5);
    expect(cues[cues.length - 1]?.end).toBe(6);
  });

  /** The words of `text` as tokens, each with the seconds it takes. */
  const timed = (text: string, at: Array<[number, number]>) =>
    text.split(' ').map((w, i) => ({
      text: i === 0 ? w : ` ${w}`,
      t0: at[i]?.[0] ?? 0,
      t1: at[i]?.[1] ?? 0,
      p: 0.9,
    }));

  it('drops a line the model was not sure of', () => {
    const unsure = seg(0, 2, "I'm going to kill you.", { p: 0.3 });
    const sure = seg(2, 4, 'Good night, kids.', { p: 0.4 });
    expect(segmentsToCues([unsure, sure], 'live', 0, 4).map((c) => c.text)).toEqual([
      'Good night, kids.',
    ]);
  });

  it('gives two sentences with a pause between them a line each', () => {
    const text = 'Are you hurt? I am okay.';
    const tokens = timed(text, [
      [0, 0.4],
      [0.4, 0.8],
      [0.8, 1.6],
      [1.6, 2.6],
      [2.6, 2.9],
      [2.9, 3.4],
    ]);
    const cues = segmentsToCues([seg(0, 3.5, text, { tokens })], 'live', 0, 4, [
      [0.1, 1.4],
      [2.4, 3.5],
    ]);
    expect(cues).toMatchObject([
      { start: 0, end: 1.4, text: 'Are you hurt?' },
      { start: 2.4, end: 3.5, text: 'I am okay.' },
    ]);
    // Said in one breath they are one line.
    expect(
      segmentsToCues([seg(0, 3.5, text, { tokens })], 'live', 0, 4, [[0.1, 3.5]]),
    ).toHaveLength(1);
  });

  it('cuts a long line after a sentence, not in the middle of one', () => {
    const first = 'Look, we have to follow our passions, all of us.';
    const second = 'You have your robotics and I just want to be awesome in space.';
    const cues = segmentsToCues([seg(0, 6, `${first} ${second}`)], 'quality', 0, 6);
    expect(cues.map((c) => c.text)).toEqual([first, second]);
    expect(cues[0]?.end).toBeLessThanOrEqual(cues[1]?.start ?? 0);
  });

  it('counts a full-width character as the two it takes on screen', () => {
    const text =
      '私は長い間この街に住んでいますがまだ誰も本当のことを教えてくれませんでしたので自分で調べることにしましたそして今日';
    const cues = segmentsToCues([seg(0, 6, text)], 'quality', 0, 6);
    expect(cues.length).toBeGreaterThanOrEqual(2);
    expect(cues.map((c) => c.text).join('')).toBe(text);
    expect(cues.every((c) => c.text.length <= 42 && c.end > c.start)).toBe(true);
  });

  it.each([
    [
      'Thai',
      'th',
      'ผมไม่ได้ทำผิดอะไรเลยนะครับแต่ไม่มีใครเชื่อผมเลยสักคนเดียวตั้งแต่วันที่ผมเข้ามาอยู่ที่นี่เมื่อหลายปีก่อนโน้นแล้วคุณจะเชื่อผมไหม',
    ],
    ['Burmese', 'my', 'ကျွန်တော်ဘာအမှားမှမလုပ်ခဲ့ပါဘူးဒါပေမဲ့ဘယ်သူမှကျွန်တော့်ကိုမယုံကြပါဘူးဒီနေရာကိုရောက်လာတဲ့နေ့ကစပြီးတော့ပေါ့'],
    [
      'Chinese',
      'zh',
      '他低着头对我说：“我什么都没有做错，我真的什么都不知道。”可是从他来到这里的第一天起，就没有一个人愿意相信他说的话。',
    ],
  ])('cuts a line of %s between two words', (_name, lang, text) => {
    const cues = segmentsToCues([seg(0, 9, text)], 'live', 0, 9);
    expect(cues.length).toBeGreaterThanOrEqual(2);
    expect(cues.map((c) => c.text).join('')).toBe(text);
    const words = new Intl.Segmenter(lang, { granularity: 'word' }).segment(text);
    const starts = new Set(Array.from(words, (w) => w.index));
    let at = 0;
    for (const c of cues) {
      expect(starts.has(at)).toBe(true);
      // A mark belongs to the letter before it, a full stop to the sentence.
      expect(c.text).not.toMatch(/^[\p{M}\p{Pe}\p{Pf}\p{Po}]/u);
      at += c.text.length;
    }
  });

  it('never lets one cue overlap the next', () => {
    const cues = segmentsToCues([seg(0, 3, 'One.'), seg(2, 6, 'Two.')], 'live', 0, 10);
    expect(cues[0]?.end).toBe(2);
  });

  const shown = (segments: Segment[], spans?: Array<[number, number]>) =>
    segmentsToCues(segments, 'live', 0, 15, spans).map((c) => [Math.round(c.start), c.text]);

  it('puts the words of a first segment that began with a noise at its end', () => {
    // Tears of Steel at 3:00: twelve seconds of machines, then the line.
    const noise: Array<[number, number]> = [
      [0.2, 1.4],
      [3, 7],
      [10.9, 12],
    ];
    const tokens = [' Are', ' you', ' ready?'].map((text, i) => ({
      text,
      t0: 4 * i,
      t1: 4 * i + 4,
      p: 0.9,
    }));
    expect(shown([seg(0, 12, 'Are you ready?', { tokens }), seg(12, 14, 'Yes.')], noise)).toEqual([
      [10, 'Are you ready?'],
      [12, 'Yes.'],
    ]);
    // Only the first begins where the window does for want of anything better.
    expect(shown([seg(0, 2, 'Come on.'), seg(2, 8, 'Are you ready?')])[1]?.[0]).toBe(2);
    // Said slowly it is no noise.
    expect(shown([seg(0, 4, 'I am telling you, Emo.')])).toEqual([[0, 'I am telling you, Emo.']]);
  });

  it('keeps once what the decoder says again, where it was said', () => {
    const lines = (at: number[], ...texts: string[]) =>
      at.map((t, i) => seg(t, t + 2, texts[i % texts.length] as string));
    // A stutter: the first, however long it goes on.
    expect(shown(lines([0, 2, 4, 6, 8, 10], 'Follow me!'))).toEqual([[0, 'Follow me!']]);
    expect(shown(lines([0, 2, 4, 6], 'No, Emo!', "It's a trap."))).toEqual([
      [0, 'No, Emo!'],
      [2, "It's a trap."],
    ]);
    // Much later it is the same line, set too early the first time.
    expect(shown(lines([0, 2, 7, 9], 'Are you ready?', 'Of course.'))).toEqual([
      [7, 'Are you ready?'],
      [9, 'Of course.'],
    ]);
    // Two who say the same with something between them are no loop.
    expect(shown(lines([0, 2, 4], 'No.', 'Yes!'))).toHaveLength(3);
  });
});

describe('CueStore', () => {
  const cue = (start: number, end: number, tier: Cue['tier'], text = 'x'): Cue => ({
    start,
    end,
    text,
    tier,
  });

  it('quality replaces live on the same span, live never touches quality', () => {
    const s = new CueStore();
    const events: Array<[number, number]> = [];
    s.listen((a, r) => events.push([a.length, r.length]));
    s.replace(0, 6, [cue(0, 2, 'live'), cue(3, 5, 'live')], 'live');
    s.replace(0, 15, [cue(0, 2, 'quality'), cue(4, 6, 'quality')], 'quality');
    expect(s.cues.map((c) => c.tier)).toEqual(['quality', 'quality']);
    s.replace(6, 12, [cue(5, 7, 'live'), cue(8, 10, 'live')], 'live');
    expect(s.cues.map((c) => [c.start, c.tier])).toEqual([
      [0, 'quality'],
      [4, 'quality'],
      [8, 'live'],
    ]);
    expect(events).toEqual([
      [2, 0],
      [2, 2],
      [1, 0],
    ]);
  });

  it('keeps what sticks out of a live line that a quality window cuts in two', () => {
    const s = new CueStore();
    s.replace(0, 30, [cue(2, 9, 'live', 'a'), cue(19.8, 24, 'live', 'b')], 'live');
    s.replace(4, 20, [cue(4, 6, 'quality', 'c')], 'quality');
    expect(s.cues.map((c) => [c.start, c.end, c.text])).toEqual([
      [2, 4, 'a'],
      [4, 6, 'c'],
      [20, 24, 'b'],
    ]);
    // Until that tier comes to it. A moment is nothing to keep.
    s.replace(20, 23.7, [], 'quality');
    expect(s.cues.map((c) => c.text)).toEqual(['a', 'c']);
  });

  it('a later live window replaces an earlier live one', () => {
    const s = new CueStore();
    s.replace(0, 6, [cue(1, 2, 'live', 'a')], 'live');
    s.replace(0, 6, [cue(1, 2, 'live', 'b')], 'live');
    expect(s.cues.map((c) => c.text)).toEqual(['b']);
    s.clear();
    expect(s.cues).toEqual([]);
  });
});

describe('vtt', () => {
  it('formats timestamps and escapes markup', () => {
    expect(formatTimestamp(3723.456)).toBe('01:02:03.456');
    const vtt = cuesToVtt([cue(0.5, 2, 'a <b> & c'), cue(3, 3, 'empty')]);
    expect(vtt).toBe('WEBVTT\n\n00:00:00.500 --> 00:00:02.000\na &lt;b&gt; &amp; c\n\n');
  });
  const cue = (start: number, end: number, text: string): Cue => ({
    start,
    end,
    text,
    tier: 'live',
  });
});

describe('trimToSpeech', () => {
  const cue = (start: number, end: number): Cue => ({ start, end, text: 'x', tier: 'live' });

  it('moves a start that sits in silence forward to the voice, and an end back to it', () => {
    const spans: Array<[number, number]> = [
      [14, 15.8],
      [18, 21.4],
    ];
    const [a] = trimToSpeech([cue(15.8, 21.4)], spans);
    expect(a?.start).toBe(18);
    expect(a?.end).toBe(21.4);
    const [b] = trimToSpeech([cue(18, 23)], spans);
    expect(b?.start).toBe(18);
    expect(b?.end).toBe(21.4);
  });

  it('leaves a cue alone when both edges are on speech, or when trimming would empty it', () => {
    const spans: Array<[number, number]> = [[10, 12]];
    expect(trimToSpeech([cue(10.1, 11.9)], spans)[0]).toMatchObject({ start: 10.1, end: 11.9 });
    expect(trimToSpeech([cue(13, 14)], spans)[0]).toMatchObject({ start: 13, end: 14 });
    expect(trimToSpeech([cue(13, 14)], [])[0]).toMatchObject({ start: 13, end: 14 });
  });
});

describe('held', () => {
  const cue = (start: number, end: number, text: string): Cue => ({
    start,
    end,
    text,
    tier: 'live',
  });

  it('keeps a short line up long enough to read', () => {
    const [a, b] = held([cue(10, 10.6, 'Ah!'), cue(20, 20.8, 'Who is hungry for some lunch now?')]);
    expect(a?.end).toBeCloseTo(11.2);
    // 33 characters at 17 a second.
    expect(b?.end).toBeCloseTo(20 + 33 / 17);
  });

  it('closes a short gap and never runs into the next line', () => {
    const [a, b, c] = held([
      cue(0, 2, 'One line here.'),
      cue(2.5, 3, 'Go!'),
      cue(3.4, 6, 'Then a third.'),
    ]);
    expect(a?.end).toBe(2.5);
    expect(b?.end).toBe(3.4);
    expect(c?.end).toBe(6);
  });

  it('leaves a gap the screen should show, and the heard times alone', () => {
    const heard = [cue(0, 2, 'First line.'), cue(10, 12, 'After a pause.')];
    const [a] = held(heard);
    expect(a?.end).toBe(2);
    expect(heard[0]?.end).toBe(2);
  });
});

describe('a character split across tokens', () => {
  it('is left out of the line, not shown as a replacement mark', () => {
    const cues = segmentsToCues([seg(0, 2, 'ありがとう�')], 'live', 0, 10);
    expect(cues.map((c) => c.text)).toEqual(['ありがとう']);
  });
});

describe('decoder loops', () => {
  // Heard live on The Powerpuff Girls Movie at 66 s: dozens of cues of this.
  const loop = Array.from({ length: 20 }, () => '**** of').join(' ');

  it('drops a looped segment whole, and keeps the lines around it', () => {
    const cues = segmentsToCues(
      [seg(60, 64, 'Who is there to help?'), seg(64, 66, loop), seg(66, 68, 'Fear not.')],
      'live',
      60,
      68,
    );
    expect(cues.map((c) => c.text)).toEqual(['Who is there to help?', 'Fear not.']);
  });

  it('tells a loop from speech', () => {
    expect(looped(loop)).toBe(true);
    expect(
      looped('the city of townsville is under attack again and the girls are on their way'),
    ).toBe(false);
    expect(looped('Yes yes yes.')).toBe(false);
    expect(isJunk('**** ****')).toBe(true);
  });

  it('drops a word the decoder stuck in, and shortens a short stutter', () => {
    // Heard on the same film at 81 s with the released loader.
    expect(looped(`there was a ${'s-'.repeat(40)}`)).toBe(true);
    const [c] = segmentsToCues(
      [seg(0, 2, 'I s-s-s-s-s-s-see. Aaaaaaah! In 1000000 years.')],
      'live',
      0,
      2,
    );
    expect(c?.text).toBe('I s-s-s-see. Aaaah! In 1000000 years.');
  });

  it('collapses a short repeat of words with no word boundary', () => {
    const [c] = segmentsToCues([seg(0, 2, 'Oh **** **** ****!')], 'live', 0, 2);
    expect(c?.text).toBe('Oh ****!');
  });
});
