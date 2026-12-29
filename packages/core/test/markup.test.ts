import { describe, expect, it } from 'vitest';
import { plainFile, toVtt } from '../src/convert.js';

/**
 * Caption renderers exist that decode a cue and set it as innerHTML, and that put the name
 * of a <v> or the class of a <c> in an attribute. What leaves here has to stay text in them.
 */
const srt = (t: string) => `1\n00:00:01,000 --> 00:00:02,000\n${t}\n`;
const ass = (t: string) =>
  `[Events]\nFormat: Start, End, Text\nDialogue: 0:00:01.00,0:00:02.00,${t}\n`;
const vtt = (t: string) => `WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n${t}\n`;

const IMG = 'img src=x onerror="alert(1)"';
const MARKUP = [
  `<${IMG}>`,
  `<${IMG}`,
  `<<${IMG}>>`,
  `<fo<font>nt><${IMG}>`,
  `&lt;${IMG}&gt;`,
  `&LT;${IMG}&GT;`,
  `&lt${IMG}&gt`,
  `&nvlt;${IMG}&nvgt;`,
  `&#60;${IMG}&#62;`,
  `&#60${IMG}&#62`,
  `&#0000060;${IMG}&#0062;`,
  `&#x3c;${IMG}&#X3E;`,
  `&#x0003C;${IMG}&#x3e;`,
  `&amp;lt;${IMG}&amp;gt;`,
  `&amp;amp;#60;${IMG}&amp;amp;gt;`,
  `&#38;#60;${IMG}&#x26;#62;`,
  `&&num;60;${IMG}&&num;62;`,
  `&am&#112;;lt;${IMG}`,
  `&<font>lt;${IMG}`,
  `&<b></b>lt;${IMG}`,
  `&#6<i>0;${IMG}</i>`,
  `&amp;<b></b>l<i></i>t;${IMG}`,
  `&\0lt;${IMG}`,
  `&{\\b1}lt;${IMG}`,
  `&{\\b<b>1}lt;${IMG}`,
  `&${'amp;'.repeat(40)}lt;${IMG}`,
  `<v "><${IMG}>>x</v>`,
  `<v &quot;&gt;&lt;${IMG}&gt;>x</v>`,
  '<v a" onfocus="alert(1)" autofocus x=">x</v>',
  "<v a' onfocus='alert(1)' x='>x</v>",
  '<c.a"onfocus="alert(1)".b>x</c>',
  '<c.a&quot;onfocus=alert(1)>x</c>',
  '<lang en" onfocus="alert(1)">x</lang>',
  '<b onclick="alert(1)">x</b>',
  '<i.a" onclick="alert(1)">x</i>',
  '<ruby onclick=alert(1)>x<rt onclick=alert(1)>y</rt></ruby>',
  '<00:00:01.000" onfocus=alert(1)>x',
  '<svg/onload=alert(1)>',
  '<v 00:03.000 --> 00:04.000>x',
  `<v \n\n00:00:03.000 --> 00:00:04.000\n<${IMG}>`,
];

/** As a renderer that decodes more than once reads a cue. */
const NAMES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  nvlt: '<',
  nvgt: '>',
  num: '#',
};
function decode(s: string): string {
  return s
    .replace(/&#x0*([0-9a-f]+);?/gi, (_, n) => String.fromCodePoint(Number.parseInt(n, 16)))
    .replace(/&#0*(\d+);?/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&(amp|lt|gt|nvlt|nvgt|num);?/gi, (_, n) => NAMES[n.toLowerCase()] as string)
    .replace(/&quot;?/gi, '"');
}
const PLAIN =
  /<(?:\/?(?:b|i|u|c|v|lang|ruby|rt)|(?:b|i|u|c|ruby|rt)(?:\.[\p{L}\p{N}_-]+)*|(?:v|lang)(?:\.[\p{L}\p{N}_-]+)*(?: [\p{L}\p{M}\p{N} ._’-]+)?|(?:\d\d:)?\d\d:\d\d\.\d{3})>/gu;

function expectPlain(file: string, why: string) {
  let s = file;
  for (let i = 0; i < 4; i++) {
    const rest = s
      .split('\n')
      .filter((l) => !/^\d\d:\d\d:\d\d[.,]\d{3} --> \d\d:\d\d:\d\d[.,]\d{3}/.test(l))
      .join('\n')
      .replace(PLAIN, '');
    expect(rest, `${why}, decoded ${i} times`).not.toContain('<');
    // As one that takes out what it does not draw.
    const drawn = rest.replace(/\{[^}]*\}|\0/g, '');
    expect(decode(decode(drawn)), `${why}, with nothing in between`).not.toContain('<');
    s = decode(s);
  }
}

describe('what a cue may carry into a page', () => {
  for (const t of MARKUP) {
    it(JSON.stringify(t).slice(0, 70), () => {
      expectPlain(toVtt(srt(t), 'srt'), 'srt');
      expectPlain(toVtt(ass(t.replaceAll('\n', '\\N')), 'ass'), 'ass');
      expectPlain(toVtt(ass(t.replaceAll('\n', '\\N')), 'ssa'), 'ssa');
      expectPlain(toVtt(vtt(t), 'vtt'), 'vtt');
      expectPlain(plainFile(vtt(t).replaceAll('\n', '\r\n'), 'vtt'), 'vtt as it is');
      expectPlain(plainFile(srt(t), 'SRT'), 'srt as it is');
      expectPlain(plainFile(ass(t.replaceAll('\n', '\\N')), 'ass'), 'ass as it is');
    });
  }

  it('nor in the header, a note, a style, an identifier or the settings of a cue', () => {
    const bad = `<${IMG}>`;
    expectPlain(
      plainFile(
        `WEBVTT ${bad}\n\nNOTE ${bad}\n\nSTYLE\n::cue { color: red } ${bad}\n\nid ${bad}\n00:00:01.000 --> 00:00:02.000\nx\n`,
        'vtt',
      ),
      'around the cues',
    );
    expect(plainFile(`00:01.000 --> 00:02.000 align:start ${bad}\nx`, 'vtt')).toMatch(
      /^00:01\.000 --> 00:02\.000 align:start [^<>"=&]*\nx$/,
    );
  });
});

it('an arrow in the text of a cue starts no other cue', () => {
  const arrows = (s: string) => s.split('\n').filter((l) => l.includes('-->')).length;
  for (const t of ['a --> b', 'x 00:03.000 --> 00:04.000', '<v a-->b', '<c.a-->b', '<v a -->b']) {
    expect(arrows(toVtt(srt(t), 'srt')), t).toBe(1);
    expect(arrows(toVtt(ass(t), 'ass')), t).toBe(1);
    expect(arrows(toVtt(vtt(t), 'vtt')), t).toBe(1);
  }
});

describe('files as people make them', () => {
  it('a stored WebVTT comes back byte for byte', () => {
    const file =
      '\ufeffWEBVTT Kind: captions; Language: en\r\n\r\nSTYLE\r\n::cue(v[voice="Bob"]) { color: #ff0 }\r\n\r\n' +
      'REGION\r\nid:fred\r\nwidth:40%\r\n\r\nNOTE it\'s "fine" & short\r\n\r\n' +
      '1 - intro\r\n00:01.000 --> 01:00:02.500 region:fred position:10%,line-left align:start size:35% line:-1\r\n' +
      '<v.loud Bob Jean-Luc>Hi, <i>you</i>!</v> <b>Bold</b> <u>line</u>\r\n<c.yellow.bg_blue>Tom & Jerry</c>\r\n\r\n' +
      '00:03.000 --> 00:04.000\r\nWe <00:00:03.500><c>light</c> <00:03.700>up &amp; it&#39;s&nbsp;5&#8364; &lrm;caf&eacute;\r\n' +
      '<lang en-GB>hi</lang> <ruby>漢<rt>kan</rt></ruby>\r\n>> JOHN: a > b &gt; c &amp;gt; d\r\n';
    expect(plainFile(file, 'vtt')).toBe(file);
  });

  it('a file a player reads itself comes back byte for byte', () => {
    const sub = '1\r\n00:00:01,000 --> 00:00:02,000 X1:10 X2:20\r\n{\\an8}<i>Hi</i> & bye\r\n';
    expect(plainFile(sub, 'srt')).toBe(sub);
    for (const time of ['1 00:00:01,000 --> 00:00:02,000', '00: 00: 01,000 --> 00: 00: 02,000 '])
      for (const end of ['\n', '\r\n', '\r']) {
        const odd = ['1', time, 'Hi & <i>bye</i>', '', '2', time, 'So', ''].join(end);
        expect(plainFile(odd, 'srt')).toBe(odd);
      }
    const styled =
      '[V4+ Styles]\nStyle: Default,Arial,&H00FFFFFF\n[Fonts]\nfontname: a.ttf\n!<>&#60;\n' +
      ass('{\\c&H00FF00&\\i1}Hi{\\i0}\\Nthere');
    expect(plainFile(styled, 'ass')).toBe(styled);
    expect(plainFile('{0}{25}a < b', 'sub')).toBe('{0}{25}a < b');
  });

  it('SubRip keeps italics, bold and the words of a font tag', () => {
    expect(
      toVtt(srt('<i>One</i> <B>two</B> <font color="#fff">three</font> & 4'), 'srt'),
    ).toContain('\n<i>One</i> <b>two</b> three &amp; 4\n');
    expect(toVtt(srt('Tom &amp; Jerry &#39;n&#39; co'), 'srt')).toContain(
      '\nTom &amp; Jerry &#39;n&#39; co\n',
    );
    expect(toVtt(srt('>> JOHN: 1 < 2'), 'srt')).toContain('\n>> JOHN: 1 ‹ 2\n');
  });
});
