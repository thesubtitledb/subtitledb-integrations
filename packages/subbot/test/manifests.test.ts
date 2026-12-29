import { describe, expect, it } from 'vitest';
import type { Sound } from '../src/asr/protocol.js';
import { fillTemplate, isoDuration, parseMpd } from '../src/audio/dash.js';
import { parseM3u8, pickHlsAudio } from '../src/audio/hls.js';
import { find, parseXml } from '../src/audio/xml.js';
import { mediaText } from './fixtures.js';

const BASE = 'https://cdn.example.test/v/';

describe('m3u8', () => {
  it('reads a TS media playlist into timed segments', () => {
    const p = parseM3u8(mediaText('hls-ts/index.m3u8'), `${BASE}hls-ts/index.m3u8`);
    if (p.kind !== 'media') throw new Error('expected media');
    expect(p.endlist).toBe(true);
    expect(p.segments).toHaveLength(5);
    expect(p.segments[0]).toMatchObject({ uri: `${BASE}hls-ts/seg000.ts`, start: 0, map: null });
    expect(p.segments[1]?.start).toBeCloseTo(p.segments[0]?.duration ?? 0, 5);
    const total = p.segments.reduce((n, s) => n + s.duration, 0);
    expect(total).toBeGreaterThan(19.5);
  });

  it('carries the init segment of an fmp4 playlist on every segment', () => {
    const p = parseM3u8(mediaText('hls-fmp4/index.m3u8'), `${BASE}hls-fmp4/index.m3u8`);
    if (p.kind !== 'media') throw new Error('expected media');
    expect(p.segments.every((s) => s.map?.uri === `${BASE}hls-fmp4/init.mp4`)).toBe(true);
    expect(p.segments[0]?.uri).toBe(`${BASE}hls-fmp4/seg000.m4s`);
  });

  it('reads a master playlist and picks the audio rendition', () => {
    const p = parseM3u8(mediaText('hls-alt/master.m3u8'), `${BASE}hls-alt/master.m3u8`);
    if (p.kind !== 'master') throw new Error('expected master');
    expect(p.variants).toHaveLength(1);
    expect(p.audio[0]).toMatchObject({ groupId: 'aud', language: 'en', isDefault: true });
    expect(pickHlsAudio(p)?.uri).toBe(`${BASE}hls-alt/audio/index.m3u8`);
  });

  it('falls back to the variant when its audio is muxed in', () => {
    const p = parseM3u8(
      ['#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=800000,CODECS="avc1,mp4a"', 'v/index.m3u8'].join(
        '\n',
      ),
      `${BASE}master.m3u8`,
    );
    if (p.kind !== 'master') throw new Error('expected master');
    expect(pickHlsAudio(p)?.uri).toBe(`${BASE}v/index.m3u8`);
  });

  it('takes the default soundtrack when that is inside the variant, or the one asked for', () => {
    const p = parseM3u8(
      [
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",LANGUAGE="en",DEFAULT=YES',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Spanish",LANGUAGE="es",URI="es.m3u8"',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Latin",LANGUAGE="es-419",URI="la.m3u8"',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Critics",LANGUAGE="en",URI="critics.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=800000,AUDIO="a"',
        'v/index.m3u8',
      ].join('\n'),
      `${BASE}master.m3u8`,
    );
    if (p.kind !== 'master') throw new Error('expected master');
    const uri = (want?: Sound) => pickHlsAudio(p, want)?.uri.slice(BASE.length);
    expect(uri()).toBe('v/index.m3u8');
    expect(uri({ lang: 'spa' })).toBe('es.m3u8');
    expect(uri({ lang: 'es-419' })).toBe('la.m3u8');
    // Its name says more than its language, and one that is not here is the default one.
    expect(uri({ lang: 'en', name: 'Critics' })).toBe('critics.m3u8');
    expect(uri({ lang: 'fr', name: 'French' })).toBe('v/index.m3u8');
  });

  it('reads byte ranges, with an omitted offset continuing the last one', () => {
    const p = parseM3u8(
      [
        '#EXTM3U',
        '#EXT-X-MAP:URI="one.mp4",BYTERANGE="600@0"',
        '#EXTINF:4.0,',
        '#EXT-X-BYTERANGE:1000@600',
        'one.mp4',
        '#EXTINF:4.0,',
        '#EXT-X-BYTERANGE:500',
        'one.mp4',
      ].join('\n'),
      `${BASE}p.m3u8`,
    );
    if (p.kind !== 'media') throw new Error('expected media');
    expect(p.segments[0]?.byteRange).toEqual([600, 1600]);
    expect(p.segments[1]?.byteRange).toEqual([1600, 2100]);
    expect(p.segments[0]?.map?.byteRange).toEqual([0, 600]);
  });

  it('unlocks a segment by its number where the key names no IV', () => {
    const p = parseM3u8(
      [
        '#EXTM3U',
        '#EXT-X-MEDIA-SEQUENCE:65535',
        '#EXT-X-KEY:METHOD=AES-128,URI="film.key"',
        '#EXTINF:4.0,',
        'a.ts',
        '#EXTINF:4.0,',
        'b.ts',
        '#EXT-X-KEY:METHOD=NONE',
        '#EXTINF:4.0,',
        'c.ts',
      ].join('\n'),
      `${BASE}p.m3u8`,
    );
    if (p.kind !== 'media') throw new Error('expected media');
    expect(p.segments.map((x) => x.key && [x.key.uri, [...x.key.iv.slice(12)]])).toEqual([
      [`${BASE}film.key`, [0, 0, 255, 255]],
      [`${BASE}film.key`, [0, 1, 0, 0]],
      null,
    ]);
  });
});

describe('mpd', () => {
  it('reads a SegmentTemplate with a timeline', () => {
    const [a] = parseMpd(mediaText('dash/manifest.mpd'), `${BASE}dash/manifest.mpd`);
    expect(a?.codecs).toBe('mp4a.40.2');
    expect(a?.init?.uri).toBe(`${BASE}dash/init-1.m4s`);
    expect(a?.segments).toHaveLength(5);
    expect(a?.segments?.[0]).toMatchObject({ uri: `${BASE}dash/chunk-1-00001.m4s`, start: 0 });
    expect(a?.segments?.[4]?.uri).toBe(`${BASE}dash/chunk-1-00005.m4s`);
    const end = (a?.segments?.[4]?.start ?? 0) + (a?.segments?.[4]?.duration ?? 0);
    expect(end).toBeGreaterThan(19.5);
    expect(a?.duration).toBe(20);
  });

  it('reads a SegmentTemplate with a fixed duration', () => {
    const [a] = parseMpd(mediaText('dash-number/manifest.mpd'), `${BASE}dash-number/manifest.mpd`);
    expect(a?.segments?.length).toBeGreaterThanOrEqual(5);
    expect(a?.segments?.[1]?.uri).toBe(`${BASE}dash-number/chunk-1-00002.m4s`);
  });

  it('names and counts segments as players do', () => {
    const uris = (template: string) => {
      const mpd = `<MPD><Period start="PT30S" duration="PT19.84S"><AdaptationSet contentType="audio">
        <Representation id="a"><SegmentTemplate timescale="48000" media="$Time$.m4s" ${template}
        </Representation></AdaptationSet></Period></MPD>`;
      return parseMpd(mpd, BASE)[0]?.segments?.map((s) => s.uri.slice(BASE.length));
    };
    const last = `${9 * 95232}.m4s`;
    // Ten to the end of the period, by a sum that comes to a hair more.
    const line = uris(
      '><SegmentTimeline><S t="0" d="95232" r="-1"/></SegmentTimeline></SegmentTemplate>',
    );
    expect([line?.length, line?.[0], line?.[9]]).toEqual([10, '0.m4s', last]);
    // The time in the name is that in the period, whatever the media's own clock says.
    const even = uris('duration="95232" presentationTimeOffset="600000"/>');
    expect([even?.length, even?.[0], even?.[9]]).toEqual([10, '0.m4s', last]);
  });

  it('reads SegmentBase as an indexed file', () => {
    const mpd = `<MPD mediaPresentationDuration="PT10S"><Period><AdaptationSet contentType="audio" lang="fr">
      <Representation id="a" bandwidth="1" mimeType="audio/mp4" codecs="mp4a.40.2"><BaseURL>audio.mp4</BaseURL>
      <SegmentBase indexRange="800-1200"><Initialization range="0-799"/></SegmentBase></Representation>
      </AdaptationSet></Period></MPD>`;
    const [a] = parseMpd(mpd, `${BASE}m.mpd`);
    expect(a?.language).toBe('fr');
    expect(a?.init).toEqual({ uri: `${BASE}audio.mp4`, byteRange: [0, 800] });
    expect(a?.indexed).toEqual({ uri: `${BASE}audio.mp4`, indexRange: [800, 1201] });
    expect(a?.segments).toBeNull();
  });

  it('prefers the asked language and the cheapest representation', () => {
    const mpd = `<MPD mediaPresentationDuration="PT8S"><Period>
      <AdaptationSet contentType="audio" lang="en"><SegmentTemplate media="$RepresentationID$-$Number$.m4s" duration="4" startNumber="1"/>
        <Representation id="hi" bandwidth="200"/><Representation id="lo" bandwidth="100"/></AdaptationSet>
      <AdaptationSet contentType="audio" lang="de"><SegmentTemplate media="$RepresentationID$-$Number$.m4s" duration="4" startNumber="1"/>
        <Representation id="de" bandwidth="100"/></AdaptationSet>
      </Period></MPD>`;
    expect(parseMpd(mpd, `${BASE}m.mpd`)[0]?.segments?.[0]?.uri).toBe(`${BASE}lo-1.m4s`);
    const german = parseMpd(mpd, `${BASE}m.mpd`, { lang: 'de' })[0];
    expect(german?.segments?.map((s) => s.uri)).toEqual([`${BASE}de-1.m4s`, `${BASE}de-2.m4s`]);
  });

  it('tells two soundtracks in one language apart, however the player names them', () => {
    const set = (name: string, inside: string) =>
      `<AdaptationSet contentType="audio" lang="eng">${inside}<SegmentTemplate media="${name}-$Number$" duration="4"/><Representation id="${name}"/></AdaptationSet>`;
    const mpd = `<MPD mediaPresentationDuration="PT4S"><Period>${set('film', '')}${set('critics', '<Role value="commentary"/>')}${set('blind', '<Label>Described</Label>')}</Period></MPD>`;
    const name = (want: Sound) => {
      const [a] = parseMpd(mpd, `${BASE}m.mpd`, want);
      return [a?.sound, a?.segments?.[0]?.uri.slice(BASE.length)];
    };
    expect(name({ lang: 'en' })).toEqual([0, 'film-1']);
    // As dash.js and Shaka tell it, and Video.js.
    expect(name({ lang: 'en', role: 'commentary' })).toEqual([1, 'critics-1']);
    expect(name({ lang: 'eng', name: 'eng (commentary)' })).toEqual([1, 'critics-1']);
    expect(name({ lang: 'en', name: 'Described' })).toEqual([2, 'blind-1']);
  });

  it('refuses more segments than any film has', () => {
    const mpd = (template: string, periods = 1) =>
      parseMpd(
        `<MPD>${`<Period duration="PT9000H"><AdaptationSet contentType="audio"><Representation id="a">
        <SegmentTemplate media="$Time$.m4s" ${template}</Representation></AdaptationSet></Period>`.repeat(
          periods,
        )}</MPD>`,
        BASE,
      );
    const line = (s: string) =>
      `><SegmentTimeline><S t="0" ${s}/></SegmentTimeline></SegmentTemplate>`;
    const many = /more segments/;
    expect(() => mpd(line('d="1" r="4000000000"'))).toThrow(many);
    expect(() => mpd(line('d="0" r="-1"'))).toThrow(many);
    expect(() => mpd('timescale="1000" duration="1"/>')).toThrow(many);
    expect(() => mpd(line('d="1" r="299999"'), 2)).toThrow(many);
    // A week of 2 s each.
    expect(mpd(line('d="2" r="302399"'))[0]?.segments).toHaveLength(302_400);
  });

  it('fills templates', () => {
    expect(fillTemplate('$Number%0999999999d$', { id: 'a', number: 7 }).length).toBeLessThan(100);
    expect(
      fillTemplate('$RepresentationID$-$Number%05d$-$Time$$$', { id: 'a', number: 7, time: 90 }),
    ).toBe('a-00007-90$');
    expect(isoDuration('PT1H2M3.5S')).toBe(3723.5);
    expect(isoDuration('PT20.0S')).toBe(20);
  });
});

describe('xml', () => {
  it('reads nested elements, attributes, self-closing tags and entities', () => {
    const doc = parseXml(
      '<?xml version="1.0"?><a x="1 &amp; 2"><b/><c y=\'q\'>t&lt;</c><!-- no --></a>',
    );
    const a = find(doc, 'a');
    expect(a?.attrs.x).toBe('1 & 2');
    expect(a?.children.map((c) => c.name)).toEqual(['b', 'c']);
    expect(find(a as never, 'c')?.text).toBe('t<');
  });
});
