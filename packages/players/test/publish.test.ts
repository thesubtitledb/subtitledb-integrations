import {
  type SyncRequest,
  type SyncResult,
  syncResult,
  type TranscribeRequest,
} from '@subtitledb/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bundleSubtitle, movieBundle } from '../../core/test/fixtures.js';
import { type AttachHandle, attachSubtitleDb, BINDINGS } from '../src/index.js';
import {
  blobs,
  clearDom,
  client,
  FAKES,
  fakeVideo,
  installDom,
  published,
  resetFakes,
} from './fakes.js';

/**
 * What the player is holding at the moment a viewer would see the subtitle.
 *
 * The rest of the suite proves the adapter published something. These are the
 * players that then do something of their own to it: Clappr wipes the selection on
 * play, Plyr counts captions in its own list, Video.js hands out the page's tracks
 * alongside ours. Every one of them was found in a browser, and every one of them
 * was invisible to a test that stopped at "a track was added".
 */

beforeEach(resetFakes);
afterEach(clearDom);

/** A media element whose textTracks list follows its track children, as a real one does. */
function trackingVideo() {
  const video = fakeVideo() as unknown as {
    append(child: unknown): void;
    children: unknown[];
    textTracks: { kind?: string; mode: string }[];
  };
  const append = video.append.bind(video);
  video.append = (child: unknown) => {
    append(child);
    const el = child as { kind?: string; track?: { kind?: string; mode: string } };
    if (el.track) {
      el.track.kind = el.kind;
      video.textTracks.push(el.track);
    }
  };
  return video;
}

/**
 * Clappr's caption handling, copied from its html5 playback.
 *
 * Two behaviours are the point: ids are positions in the media element's own list,
 * and the setter refuses a track that is already showing. Together they mean the
 * player never learns about a track this adapter shows by itself, and hides it on
 * the first play.
 */
function clapprPlayer() {
  const media = trackingVideo();
  const playback = {
    el: media,
    _ccTrackId: -1,
    get closedCaptionsTracks(): { id: number; name: string; track: { mode: string } }[] {
      let id = 0;
      return media.textTracks
        .filter((t) => t.kind === 'subtitles' || t.kind === 'captions')
        .map((track) => ({ id: id++, name: '', track }));
    },
    get closedCaptionsTrackId(): number {
      return this._ccTrackId;
    },
    set closedCaptionsTrackId(trackId: number) {
      if (typeof trackId !== 'number') return;
      const tracks = this.closedCaptionsTracks;
      let shown: { id: number; track: { mode: string } } | undefined;
      if (trackId !== -1) {
        shown = tracks.find((t) => t.id === trackId);
        if (!shown) return;
        if (shown.track.mode === 'showing') return;
      }
      for (const t of tracks) if (t.track.mode !== 'hidden') t.track.mode = 'hidden';
      if (shown) shown.track.mode = 'showing';
      this._ccTrackId = trackId;
    },
  };
  const container = {
    playback,
    get closedCaptionsTracks() {
      return playback.closedCaptionsTracks;
    },
    get closedCaptionsTrackId() {
      return playback.closedCaptionsTrackId;
    },
    set closedCaptionsTrackId(id: number) {
      playback.closedCaptionsTrackId = id;
    },
  };
  return {
    core: { activeContainer: container, activePlayback: playback },
    getPlugin: () => {},
    play: () => {},
    media,
    /** What Clappr does on the first play: re-apply the id it holds, which is -1. */
    firstPlay() {
      const held = playback.closedCaptionsTrackId;
      playback.closedCaptionsTrackId = held;
    },
  };
}

const showingCount = (video: { textTracks: { mode: string }[] }): number =>
  video.textTracks.filter((t) => t.mode === 'showing').length;

async function chooseFirst(handle: {
  refresh(): Promise<unknown>;
  tracks(): { subtitle: { id: number } }[];
  select(c: unknown): Promise<void>;
}): Promise<void> {
  await handle.refresh();
  // Only one subtitle in the fixtures has bytes behind it.
  const candidate = handle.tracks().find((c) => c.subtitle.id === 1);
  if (!candidate) throw new Error('no downloadable candidate');
  await handle.select(candidate);
}

describe('what the player ends up holding', () => {
  it('clappr: the caption survives the selection reset Clappr runs on play', async () => {
    installDom();
    const { client: api } = client();
    const player = clapprPlayer();

    const handle = attachSubtitleDb(player, {
      client: api,
      languages: ['en'],
      hint: { imdbId: 'tt0133093' },
    });
    await chooseFirst(handle);
    expect(showingCount(player.media)).toBe(1);

    player.firstPlay();
    expect(showingCount(player.media)).toBe(1);
    // And Clappr agrees, so its own menu shows the right entry ticked.
    expect(player.core.activePlayback.closedCaptionsTrackId).toBe(0);
    handle.destroy();
  });

  it('plyr: selects by position in the player list, not in ours', async () => {
    installDom();
    const { client: api } = client();
    const media = trackingVideo();
    // A subtitle the host page declared in markup, before this adapter ran.
    media.textTracks.push({ kind: 'subtitles', mode: 'disabled' });
    const player = { media, toggleCaptions: () => {}, currentTrack: -1 };

    const handle = attachSubtitleDb(player, {
      client: api,
      languages: ['en'],
      hint: { imdbId: 'tt0133093' },
    });
    await chooseFirst(handle);

    // Ours is the second caption in Plyr's list. Counting our own added tracks
    // would have said 0, which is the page's subtitle.
    expect(player.currentTrack).toBe(1);
    handle.destroy();
  });

  it('videojs: destroy takes back its own tracks and leaves the page its own', async () => {
    installDom();
    const { client: api } = client();
    const page = { label: 'page markup', track: { mode: 'disabled' } };
    const remote: unknown[] = [page];
    const media = fakeVideo();
    const player = {
      addRemoteTextTrack: (opts: unknown) => {
        const entry = { ...(opts as object), track: { mode: 'disabled' } };
        remote.push(entry);
        return entry;
      },
      removeRemoteTextTrack: (t: unknown) => {
        const at = remote.indexOf(t);
        if (at >= 0) remote.splice(at, 1);
      },
      remoteTextTracks: () => remote,
      textTracks: () => remote.map((r) => (r as { track: unknown }).track),
      el: () => ({ querySelector: () => media }),
      on: () => {},
      off: () => {},
    };

    const handle = attachSubtitleDb(player, {
      client: api,
      languages: ['en'],
      hint: { imdbId: 'tt0133093' },
    });
    await chooseFirst(handle);
    expect(remote.length).toBeGreaterThan(1);

    handle.destroy();
    expect(remote).toEqual([page]);
  });

  it('videojs: the events of one load add one track, and the next film takes it back', async () => {
    installDom();
    const { client: api } = client();
    const remote: { srclang?: string; track: { mode: string } }[] = [];
    const media = fakeVideo() as unknown as { currentSrc: string };
    media.currentSrc = 'https://cdn.test/a.mp4';
    const events = new Map<string, () => void>();
    const player = {
      addRemoteTextTrack: (opts: object) => {
        const entry = { ...opts, track: { mode: 'disabled' } };
        remote.push(entry);
        return entry;
      },
      removeRemoteTextTrack: (t: never) => {
        const at = remote.indexOf(t);
        if (at >= 0) remote.splice(at, 1);
      },
      remoteTextTracks: () => remote,
      textTracks: () => remote.map((r) => r.track),
      el: () => ({ querySelector: () => media }),
      on: (type: string, fn: () => void) => events.set(type, fn),
      off: () => {},
    };
    const handle = attachSubtitleDb(player, {
      client: api,
      autoSelect: true,
      languages: ['en'],
      hint: { imdbId: 'tt0133093' },
    });
    events.get('loadstart')?.();
    await handle.refresh();
    events.get('loadedmetadata')?.();
    await handle.refresh();
    expect(remote).toHaveLength(1);

    media.currentSrc = 'https://cdn.test/b.mp4';
    events.get('loadstart')?.();
    await handle.refresh();
    expect(remote).toHaveLength(1);
    expect(remote[0]?.track.mode).toBe('showing');
    handle.destroy();
    expect(remote).toHaveLength(0);
  });

  it('shaka: side-loads the track as a subtitle, not as whatever it defaults to', async () => {
    installDom();
    const { client: api } = client();
    const got: unknown[][] = [];
    const media = fakeVideo();
    const player = {
      addTextTrackAsync: async (...args: unknown[]) => {
        got.push(args);
        return { id: got.length };
      },
      selectTextTrack: () => {},
      setTextVisibility: () => {},
      getTextTracks: () => [],
      getMediaElement: () => media,
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    const handle = attachSubtitleDb(player, {
      client: api,
      languages: ['en'],
      hint: { imdbId: 'tt0133093' },
    });
    await chooseFirst(handle);

    // Shaka takes the kind as a string and renders nothing for one it does not know.
    // 'subtitle' is not one of them, and it is one letter from the one that is.
    expect(got[0]?.[2]).toBe('subtitles');
    expect(got[0]?.[3]).toBe('text/vtt');
    handle.destroy();
  });

  it('a player that throws on add reports it instead of rejecting the select', async () => {
    installDom();
    const { client: api } = client();
    const errors: unknown[] = [];
    const media = fakeVideo();
    const player = {
      // Bitmovin's shape. Its subtitles module throws for a source it will not take,
      // and the throw came back out of select() into whatever the host page was doing.
      subtitles: {
        add: () => {
          throw new Error('unsupported subtitle format');
        },
        enable: () => {},
        remove: () => {},
        list: () => [],
      },
      getVideoElement: () => media,
    };

    const handle = attachSubtitleDb(player, {
      client: api,
      languages: ['en'],
      hint: { imdbId: 'tt0133093' },
      onError: (e) => errors.push(e),
    });
    await expect(chooseFirst(handle)).resolves.toBeUndefined();
    expect(errors.map(String)).toEqual(['Error: unsupported subtitle format']);
    handle.destroy();
  });

  it('a player hook that throws is reported, not raised at the host page', async () => {
    installDom();
    const { client: api } = client();
    const errors: unknown[] = [];
    const player = clapprPlayer();
    Object.defineProperty(player.core.activeContainer, 'closedCaptionsTrackId', {
      get: () => -1,
      set: () => {
        throw new Error('playback is gone');
      },
    });

    const handle = attachSubtitleDb(player, {
      client: api,
      languages: ['en'],
      hint: { imdbId: 'tt0133093' },
      onError: (e) => errors.push(e),
    });
    // The track is already published and showing by the time the hook runs, so the
    // subtitle is on screen either way. What the page must not get is the throw.
    await expect(chooseFirst(handle)).resolves.toBeUndefined();
    expect(errors.map(String)).toEqual(['Error: playback is gone']);
    expect(showingCount(player.media)).toBe(1);
    handle.destroy();
  });
});

/** A track as one of the fake players keeps it. */
type Kept = {
  src?: string;
  url?: string;
  mode?: string;
  track?: { mode: string };
  active?: boolean;
  enabled?: boolean;
};
const kept = (player: unknown) => published(player) as Kept[];
const linesOf = (t: Kept) => blobs[Number((t.src ?? t.url ?? '').split(':')[1])];
/** What the viewer sees. */
const onScreen = (player: unknown) => {
  const { show } = (player as { subtitle?: { show: boolean } }).subtitle ?? {};
  return kept(player)
    .filter((t) => show || (t.track ?? t).mode === 'showing' || t.active || t.enabled)
    .map(linesOf);
};
/** The player's own button. */
function turnOff(player: unknown): void {
  for (const t of kept(player)) {
    Object.assign(t.track ?? t, { mode: 'disabled' });
    Object.assign(t, { active: false, enabled: false });
  }
  Object.assign((player as { subtitle?: object }).subtitle ?? {}, { show: false });
}
/** Those that keep more than one, or take another one without loading the film again. */
const OWN = BINDINGS.filter((b) => b.api && !b.api.reloads).map((b) => b.name);

describe('a transcription, when the viewer changes the soundtrack', () => {
  it.each(OWN)('%s: is made again when it is on, and else goes', async (name) => {
    installDom();
    const player = FAKES[name]?.();
    let answer = (_: { text: string; format: 'vtt' }) => {};
    const transcriber = vi.fn(
      (_: TranscribeRequest) => new Promise<{ text: string; format: 'vtt' }>((ok) => (answer = ok)),
    );
    const done = (text: string) => answer({ text, format: 'vtt' });
    const change = () => transcriber.mock.lastCall?.[0].again?.();
    const film = { languages: ['en'], hint: { imdbId: 'tt0133093' }, client: client().client };
    const transcribe = { when: 'always' as const };
    const handle = attachSubtitleDb(player, { ...film, transcribe, transcriber });
    await handle.refresh();
    const ai = handle.tracks().find((c) => c.synthetic);
    if (!ai) throw new Error('expected a synthetic candidate');
    const chosen = handle.select(ai);
    done('one');
    await chosen;
    expect(onScreen(player)).toEqual(['one']);

    change();
    await vi.waitFor(() => expect(transcriber).toHaveBeenCalledTimes(2));
    expect(onScreen(player).at(-1)).toBe('WEBVTT\n\n');
    done('two');
    await vi.waitFor(() => expect(onScreen(player)).toEqual(['two']));

    turnOff(player);
    change();
    await new Promise((r) => setTimeout(r, 5));
    expect(transcriber).toHaveBeenCalledTimes(2);
    expect(onScreen(player)).toEqual([]);
    // Shaka cannot take it out.
    if (name !== 'shaka') expect(kept(player).map(linesOf)).not.toContain('two');
    handle.destroy();
  });
});

describe('auto sync', () => {
  const moved = (text: string, { format }: SyncRequest) => syncResult('moved', { text, format });
  const film = { languages: ['en', 'fr'], hint: { imdbId: 'tt0133093' } };
  const french = '1\n00:00:01,000 --> 00:00:02,000\nBonjour.\n';
  const corpus = () => client([{ match: /\/get\/5$/, text: french }]).client;
  async function choose(handle: AttachHandle, id: number): Promise<void> {
    if (!handle.tracks().length) await handle.refresh();
    const one = handle.tracks().find((c) => c.subtitle.id === id);
    if (one) await handle.select(one);
  }

  /** A sync that is answered by the test. */
  function byHand() {
    const asked: { early?: (text: string) => void; answer(text: string): void }[] = [];
    const syncer = (req: SyncRequest) =>
      new Promise<SyncResult>((ok) => {
        asked.push({ ...req, answer: (text) => ok(moved(text, req)) });
      });
    return { asked, sync: true, syncer };
  }

  it.each(OWN)('%s: changes the lines of one subtitle, on or off as it is', async (name) => {
    installDom();
    const player = FAKES[name]?.();
    const { asked, ...sync } = byHand();
    const onSelected = vi.fn();
    const handle = attachSubtitleDb(player, { ...film, client: corpus(), onSelected, ...sync });
    await choose(handle, 1);
    expect(onScreen(player)).toEqual([expect.stringContaining('Wake up, Neo.')]);
    asked[0]?.early?.('one, early');
    await vi.waitFor(() => expect(onScreen(player)).toEqual(['one, early']));

    // The viewer goes on to another one: what comes for the first does not bring it back.
    await choose(handle, 5);
    asked[0]?.answer('one');
    await new Promise((r) => setTimeout(r, 5));
    expect(onScreen(player)).toEqual([expect.stringContaining('Bonjour.')]);
    expect(onSelected).toHaveBeenCalledTimes(2);

    turnOff(player);
    asked[1]?.answer('two');
    await vi.waitFor(() => expect(kept(player).map(linesOf)).toContain('two'));
    expect(onScreen(player)).toEqual([]);
    // Shaka cannot take a track out, and ArtPlayer has only one.
    if (name !== 'shaka' && name !== 'artplayer')
      expect(kept(player).map(linesOf)).toEqual(['one', 'two']);

    // Back to the first in the player's own menu: that is the one a button is about.
    if (name === 'artplayer') return handle.destroy();
    const first = kept(player).find((t) => linesOf(t) === 'one') as Kept;
    Object.assign(first.track ?? first, { mode: 'showing' });
    Object.assign(first, { active: true, enabled: true });
    expect((await handle.sync()).text).toBe('one');
    // Chosen again, it is not listed twice.
    await choose(handle, 1);
    if (name !== 'shaka') expect(kept(player).map(linesOf)).toEqual(['two', 'one']);
    handle.destroy();
  });

  it('keeps an answer to itself when the page has gone on to another title', async () => {
    installDom();
    const other = movieBundle([bundleSubtitle({ id: 7, language: 'en', format: 'srt' })]);
    const { client: api } = client([{ match: /tt0000007/, body: other }]);
    const hint = { imdbId: 'tt0133093' };
    const { asked, ...sync } = byHand();
    const player = FAKES.videojs?.();
    const onSelected = vi.fn();
    const handle = attachSubtitleDb(player, { hint, client: api, onSelected, ...sync });
    await chooseFirst(handle);
    hint.imdbId = 'tt0000007';
    await handle.refresh();
    asked[0]?.answer('late');
    await new Promise((r) => setTimeout(r, 5));
    expect(kept(player)).toEqual([]);
    expect(onSelected).toHaveBeenCalledOnce();
    handle.destroy();
  });

  it('leaves off what was turned off while the player took the lines', async () => {
    installDom();
    const player = FAKES.shaka?.() as { addTextTrackAsync(...a: unknown[]): Promise<unknown> };
    const { asked, ...sync } = byHand();
    const handle = attachSubtitleDb(player, { ...film, client: corpus(), ...sync });
    await choose(handle, 1);
    const add = player.addTextTrackAsync;
    player.addTextTrackAsync = (...a) => {
      turnOff(player);
      return add(...a);
    };
    asked[0]?.answer('one');
    await vi.waitFor(() => expect(kept(player).map(linesOf)).toContain('one'));
    await new Promise((r) => setTimeout(r, 5));
    expect(onScreen(player)).toEqual([]);
    handle.destroy();
  });

  it('hands its lines once to a player that loads the film again for them', async () => {
    installDom();
    const api = corpus();
    const syncer = vi.fn(async (req: SyncRequest): Promise<SyncResult> => {
      expect(req.early).toBeUndefined();
      return moved('WEBVTT moved', req);
    });
    const player = FAKES.theoplayer?.();
    const first = attachSubtitleDb(player, { ...film, client: api, sync: true, syncer });
    await chooseFirst(first);
    expect(blobs).toEqual(['WEBVTT moved']);
    expect(onScreen(player)).toEqual(['WEBVTT moved']);
    expect(syncer).toHaveBeenCalledOnce();
    first.destroy();

    // By hand, the subtitle is there already. Turned off, it is not worth it.
    const other = FAKES.theoplayer?.();
    const handle = attachSubtitleDb(other, { ...film, client: api, syncer });
    await choose(handle, 1);
    await choose(handle, 5);
    turnOff(other);
    expect((await handle.sync()).status).toBe('moved');
    expect(blobs).toHaveLength(3);
    // On again, it is. Of the two that were chosen the player has the last one.
    for (const t of kept(other)) t.mode = 'showing';
    await handle.sync();
    expect(syncer.mock.lastCall?.[0].text).toContain('Bonjour.');
    expect(onScreen(other)).toEqual(['WEBVTT moved']);
    handle.destroy();
  });
});
