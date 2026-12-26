# Integration guide

- [Words used here](#words-used-here)
- [Install](#install)
- [A page that works](#a-page-that-works)
- [The call](#the-call)
- [Configuration](#configuration): [transcription](#transcription), [auto sync](#auto-sync)
- [The handle](#the-handle)
- [What a resolve gives you](#what-a-resolve-gives-you)
- [Results without a player](#results-without-a-player)
- [Query the API directly](#query-the-api-directly)
- [Load patterns](#load-patterns)
- [Identification](#identification)
- [What it costs](#what-it-costs)
- [Failure modes](#failure-modes)
- [Playback debugger](#playback-debugger)
- [Limits](#limits)
- [Server SDK](#server-sdk)

## Words used here

| Word      | Means                                                                  |
| --------- | ---------------------------------------------------------------------- |
| binding   | The code that talks to one player. Detected for you.                   |
| resolve   | Work out what is playing and list its subtitles. Downloads none.       |
| candidate | One subtitle on offer, with a score and a reason.                      |
| select    | Download a candidate, convert it if needed, and show it.               |
| tier      | How the title was matched. See [the table](#what-a-resolve-gives-you). |
| HI        | Hearing impaired: the subtitle also writes out sounds.                 |

## Install

No build step? Use the script tag: [cdn.md](cdn.md).

The API client is on npm: `npm i @subtitledb/core`. So is the package for a
[server of your own](#server-sdk). The player bindings are not yet, so build them:

```bash
git clone https://github.com/thesubtitledb/subtitledb-integrations
cd subtitledb-integrations
npm install
npm run build
npm run vendor      # copies the built packages into examples/vendor
```

Copy the folders you need from `examples/vendor` and map them. Every binding needs `core`.

```html
<script type="importmap">
  {
    "imports": {
      "@subtitledb/core": "./vendor/core/index.js",
      "@subtitledb/html5": "./vendor/html5-adapter/index.js",
      "@subtitledb/players": "./vendor/players-adapter/index.js",
      "@subtitledb/artplayer": "./vendor/artplayer-adapter/index.js"
    }
  }
</script>
```

With a bundler, install the folders with a `file:` path.

## A page that works

Shows an English subtitle for The Matrix. Runnable copy: `examples/minimal.html`.

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <script type="importmap">
      {
        "imports": {
          "@subtitledb/core": "./vendor/core/index.js",
          "@subtitledb/html5": "./vendor/html5-adapter/index.js"
        }
      }
    </script>
  </head>
  <body>
    <video id="player" controls src="movie.mp4"></video>

    <script type="module">
      import { attachSubtitleDb } from '@subtitledb/html5';

      const handle = attachSubtitleDb(document.getElementById('player'), {
        hint: { imdbId: 'tt0133093' },
        languages: ['en'],
        autoSelect: true,
        onError: (err) => console.error(err),
      });
    </script>
  </body>
</html>
```

If nothing appears, check these three:

- `hint`: what is playing. Without it the page is [searched for clues](#identification).
- `languages`: best first. **Without it the API answers alphabetically, so Arabic comes first.**
- `autoSelect`: shows one. Without it subtitles are only offered.

## The call

```js
import { attachSubtitleDb } from '@subtitledb/players';

const handle = attachSubtitleDb(player, { languages: ['en', 'fr'] });
```

`player` is a player instance, its container, or a `<video>`. Supported players:
[players.md](players.md).

| Package                 | Use for                                                       |
| ----------------------- | ------------------------------------------------------------- |
| `@subtitledb/players`   | Any player. The default.                                      |
| `@subtitledb/html5`     | A bare `<video>`, smallest bundle.                            |
| `@subtitledb/artplayer` | ArtPlayer with its own settings menu, or as `plugins: [...]`. |

## Configuration

The same options on every player.

| Option            | Default    | Meaning                                                                                                          |
| ----------------- | ---------- | ---------------------------------------------------------------------------------------------------------------- |
| `languages`       | none       | Best first. One request per language.                                                                            |
| `hint`            | inferred   | `{ imdbId }`, `{ tmdbId, tmdbType }`, `{ seriesImdbId, season, episode }` or `{ title, year, season, episode }`. |
| `autoSelect`      | off        | `true` for the top candidate, `'locale'` for the viewer's language, or a code like `'en-US'`.                    |
| `hearingImpaired` | off        | Prefer HI subtitles.                                                                                             |
| `transcribe`      | off        | Speech to text when nothing is found. See [transcription](#transcription).                                       |
| `sync`            | off        | Fix the timing of the chosen subtitle. See [auto sync](#auto-sync).                                              |
| `maxTracks`       | 30         | Most subtitles offered.                                                                                          |
| `convert`         | on         | Convert srt, ass and ssa to WebVTT when the player needs it.                                                     |
| `formats`         | per player | What the player renders itself: `['vtt']`, and for ArtPlayer also srt, ass and ssa.                              |
| `limit`           | 100        | Subtitles per language. Each further 100 is another request.                                                     |
| `cacheTtlMs`      | 5 minutes  | How long a resolve is reused.                                                                                    |
| `maxRequests`     | 12         | Most network calls in a session.                                                                                 |
| `apiBase`         | public API | Another SubtitleDB deployment.                                                                                   |
| `client`, `fetch` | none       | Your own transport.                                                                                              |
| `clientName`      | none       | Sent as the `client` query parameter.                                                                            |
| `player`          | detected   | Name the binding and skip detection.                                                                             |
| `onResolved`      | none       | After every resolve, also an empty one. Can fire more than once.                                                 |
| `onSelected`      | none       | When a subtitle is shown, and again when auto sync moves it.                                                     |
| `onError`         | none       | Every failure except an abort.                                                                                   |

### Transcription

Adds an **AI subtitles** row when no subtitle is found. The audio is transcribed on the
viewer's device. The model downloads only when the row is chosen.

```ts
attachSubtitleDb(video, { transcribe: true });

attachSubtitleDb(video, {
  transcribe: {
    when: 'no-match', // or 'always', 'off'
    quality: 'balanced', // or 'fast', 'best'
    language: 'auto', // the audio's language
    task: 'transcribe', // or 'translate', to English only
    model: 'auto', // one whisper.cpp model by name, or a URL to a ggml file
    models: undefined, // directory of the models; default HuggingFace
    source: undefined, // read the audio from this address instead
    status: true, // progress pill on the video
    identify: true, // switch to a matching subtitle file when one is found
    onState: (s) => {},
    onProgress: (p) => {}, // { phase: 'engine'|'model'|'transcribe', loaded, total }
  },
});
```

| `quality`  | Models                                                             |
| ---------- | ------------------------------------------------------------------ |
| `fast`     | tiny (43 MB)                                                       |
| `balanced` | tiny, then Parakeet (90 MB) for English, base (82 MB) for the rest |
| `best`     | base, then Parakeet for English, small (264 MB) for the rest       |

- A film with minutes of both English and another language downloads both second models.
- The first model runs alone with under 4 GB of memory, or with under five cores on a slow device, a touch screen that does not tell its memory (iPhone), or a browser older than Chrome 137, Firefox 153 or Safari 27.
- Your own `models` directory needs `ggml-tiny-q8_0.bin`, `ggml-base-q8_0.bin`, `ggml-small-q8_0.bin` (`best` only) and `parakeet-tdt_ctc-110m-Q4_K_M.gguf`. Without the last, English uses the same models as other languages.
- Parakeet is NVIDIA's [Parakeet TDT-CTC 110M](https://huggingface.co/nvidia/parakeet-tdt_ctc-110m) in [Handy Computer's smaller file](https://huggingface.co/handy-computer/parakeet-tdt_ctc-110m-gguf), both [CC-BY-4.0](https://creativecommons.org/licenses/by/4.0/). Credit it where your page names what it is built with.

Your CSP needs [extra directives](cdn.md#on-device-transcription-and-auto-sync).

**Identify.** The first lines heard are looked up. If a subtitle file matches, it replaces
the transcription, in the viewer's language when there is one. Uses up to five of
`maxRequests`. Off while translating.

**Language.** `auto` follows the film: a minute or more in another language is written in that
language, and many shorter exchanges once there have been a few. A set `language` holds for the
whole film.

**Audio.**

- Reads MP4, Matroska, WebM, MPEG-TS, HLS (also AES-128) and DASH, with AAC, Opus, FLAC, MP3 or Vorbis.
- AC-3, E-AC-3, DTS and DRM give `unsupported_codec`. Live streams give `unsupported_container`.
- A plain file needs a server with byte ranges.
- Pass the player object to `attachSubtitleDb`. Read directly: hls.js, Shaka, Video.js, Vidstack, ArtPlayer, DPlayer, Clappr, MediaElement, OpenPlayerJS, xgplayer, Flowplayer, Bitmovin, JW Player and THEOplayer.
- dash.js: pass the `<video>`, and dash.js as `owner`.
- Plyr or a plain `<video>` with your own hls.js, dash.js or Shaka: pass that library as `owner`, or set `source`. Not needed when it is `window.hls` or `window.player`.
- The soundtrack the viewer listens to is heard, or the default one if the player does not tell. When they change it, the transcription starts over. With `language` set, it is the one in that language.

**Requests** come from a worker, without `Referer`, cookies or your player's headers. If
the host refuses them, they are repeated from the page:

- hls.js: its own loader, with `xhrSetup`.
- Shaka: your request filters.
- dash.js and plain `<video>`: `fetch`, with cookies if the player uses them. Headers from `addRequestInterceptor` are copied in dash.js 5 only.

If the file has no CORS header, point `source` at a copy that does. On archive.org, use
`/cors/` instead of `/download/`. `source` must not be a single-use address.

**States** passed to `onState`:

```ts
{ state: 'warm', model }                                  // row on offer, nothing chosen yet
{ state: 'loading', step: 'engine' | 'model' | 'audio', loaded, total }
{ state: 'listening' }
{ state: 'live', covered, heard, duration, language }
{ state: 'paused' }                                       // captions turned off in the browser's menu
{ state: 'complete', cues }
{ state: 'identified', identified }                       // a subtitle file took over
{ state: 'error', error }
```

- `covered`: seconds done.
- `heard`: the `[from, to]` pairs done, then a second list for the bigger model if one runs.
- `language`: the one most of the film so far is in. `null` until known.
- `identified`: `sub_id`, `imdb_id`, `season`, `episode`, `lang`, `shift_ms` (added to its times) and `matched_sub_id` (the file that matched the speech).

### Auto sync

Moves a subtitle that is early, late, at the wrong speed, or cut differently. Needs loader
0.9.17 or later.

```ts
// Every chosen subtitle
attachSubtitleDb(video, { hint, autoSelect: true, sync: true });

attachSubtitleDb(video, {
  sync: {
    reference: undefined, // a subtitle of this film that is on time, any language
    source: undefined, // read the sound from this address instead
    onSync: (result, subtitle) => {},
  },
});

// The one showing now. Works without the option.
const result = await handle.sync();

// Your own file, with the script tag
const result = await SubtitleDB.sync(player, file, { reference, source });
```

`file` and `reference` take a URL (with CORS), the text, a `File` or a `<track>`, as srt,
vtt, ass or ssa. Files must be UTF-8 or UTF-16; for others, pass the text.

```ts
interface SyncResult {
  status: 'moved' | 'on-time' | 'unsure' | 'other-film' | 'failed';
  text: string; // the file, moved or as it came; '' if unreadable
  format: string;
  offsetMs: number; // film time = rate * file time + offsetMs
  rate: number;
  parts?: { fromMs: number; offsetMs: number }[]; // one offset per part, when scenes differ
  removed?: number; // lines dropped, from scenes this film does not have
  confidence: number; // 0 to 1
  by: 'speech' | 'reference';
  heard: number; // seconds of sound used
  error?: Error; // with 'failed'
}
```

| `status`     | Meaning. All but `moved` leave the file alone.                     |
| ------------ | ------------------------------------------------------------------ |
| `moved`      | It was off and has been moved.                                     |
| `on-time`    | Within 0.3 s already.                                              |
| `unsure`     | Too little speech or too few lines.                                |
| `other-film` | The lines do not fit this film. Wrong for about 1 good file in 50. |
| `failed`     | The sound or file could not be read. See `error`.                  |

- Compares when people speak, not what they say, so translations work.
- The subtitle shows at once and its lines move when the timing is known.
- Playback is not touched.
- With a `reference` no sound is read. It is faster and finds cuts better.
- Audio formats and limits are the same as for [transcription](#transcription). A plain file over 64 MB needs byte ranges.
- It needs the same [CSP directives](cdn.md#on-device-transcription-and-auto-sync), except HuggingFace.
- Shaka's menu lists a moved file again for each move; the last is right. THEOplayer shows the file only after it is compared.

Tested on 613 files. Right means 9 lines in 10 are within half a second. Of 98 files for
another film, 2 were moved, and none with a `reference`.

| The file                         | Right before | Right after | Sure but wrong |
| -------------------------------- | ------------ | ----------- | -------------- |
| as found                         | 93%          | 96%         | 0%             |
| seconds or minutes off           | 0%           | 97%         | 1%             |
| at another speed                 | 0%           | 98%         | 1%             |
| with a scene cut or added        | 0%           | 87%         | 10%            |
| any of these, with a `reference` | 40%          | 98%         | 1%             |

Cost: 0.9 MB on first use, then 40 to 70 s of the film's sound (about 200 s with a cut),
and up to 250 MB of memory while it runs. On 10 Mbit/s it takes 2 to 5 s when the sound is
a separate stream, and 4 to 12 s in MP4 and MPEG-TS.

## The handle

```ts
handle.player; // { name, label, untested, via }: the binding, and how it was found
handle.degraded; // null, or a player seen but not reached
handle.session; // the session, with the client and counters
handle.media(); // the current media element; call it each time, players swap it
await handle.refresh(); // resolve again
handle.tracks(); // candidates on offer, in menu order
handle.current(); // the last ResolveResult, or null
await handle.select(c); // download and show a candidate
await handle.sync(); // fix the timing of the one showing
handle.destroy(); // remove everything
```

**A resolve shows nothing.** Set `autoSelect`, call `select()`, or let the viewer pick in
the player's captions menu.

With `transcribe`, turning captions off in the browser's menu pauses the transcription.
Choosing AI subtitles again resumes it.

`@subtitledb/html5` has three extra options:

- `disabled`: add tracks disabled. Default true.
- `onTracks(tracks, candidates)`: tracks were added or cleared.
- `onShow(track, index, loaded)`: a track is showing.

## What a resolve gives you

`onResolved`, `handle.current()` and `handle.refresh()` give:

```ts
interface ResolveResult {
  title: Title | null; // null if nothing matched
  candidates: Candidate[]; // best first
  tier: MatchTier;
  unrenderable: number; // dropped: the player cannot render the format
  wrongEpisode: number; // dropped: filed under another episode
  partial: number; // dropped: far fewer lines than usual
  hint: MediaHint; // the identity used
  selected?: LoadedSubtitle; // when autoSelect picked one
}

interface Candidate {
  subtitle: Subtitle; // the API row
  score: number; // comparable only inside one result
  reason: string; // safe to show in a picker
}

interface LoadedSubtitle {
  candidate: Candidate;
  text: string; // after conversion
  format: string; // of `text`
  convertedFrom?: string; // the stored format, if converted
  synced?: SyncResult; // if auto sync moved it
}
```

| `tier`, best first | Matched by                                         |
| ------------------ | -------------------------------------------------- |
| `explicit-imdb`    | Your IMDb id.                                      |
| `explicit-tmdb`    | Your TMDB id.                                      |
| `series-imdb`      | The series' IMDb id, season and episode.           |
| `title`            | Title, and year if known.                          |
| `manual`           | Nothing. `candidates` is a plain search, or empty. |

If `unrenderable` is high, turn `convert` on or widen `formats`.

Helpers:

```js
import { candidateLabel, localeLanguages, toVtt } from '@subtitledb/core';

candidateLabel(candidate); // "English - HI - The.Matrix.1999.1080p.BluRay"
localeLanguages(); // ['pb', 'pt', 'en'] in a browser set to pt-BR, then en
toVtt(srtText, 'srt'); // also 'ass' and 'ssa'
```

## Results without a player

```js
import { query } from '@subtitledb/core';

const { results } = await query({
  hint: { imdbId: 'tt0133093' },
  languages: ['en'],
  convertTo: 'vtt', // also offsetMs, fps, encoding, cues; applied on load()
});
const { text, format } = await results[0].load(); // results[0].url has the address
```

With the script tag: [`SubtitleDB.query`](cdn.md#query-api).

## Query the API directly

```js
import { createClient } from '@subtitledb/core';

const sdb = createClient({ client: 'my-app/1.0' });

const bundle = await sdb.byImdb('tt0133093', { lang: 'en', limit: 1 });
```

```json
{
  "title": {
    "imdb": "tt0133093",
    "tmdb_id": 603,
    "media_type": "movie",
    "name": "The Matrix",
    "year": 1999,
    "subtitle_count": 1092,
    "subtitle_languages": { "en": 139, "es": 66, "tr": 58, "ar": 55, "pl": 52 }
  },
  "subtitles": {
    "total": 139,
    "limit": 1,
    "offset": 0,
    "items": [
      {
        "id": 1775434752,
        "language": "en",
        "format": "srt",
        "cues": 1834,
        "duration_s": 8094,
        "bytes": 110564,
        "encoding": "utf-8",
        "release_name": "The.Matrix.1999.WEB-DL.TUBI",
        "hearing_impaired": false,
        "fps": null,
        "added_at": "2023-03-02T03:07:00Z",
        "download_url": "https://api.thesubtitledb.org/get/1775434752"
      }
    ]
  }
}
```

### Six lookups

All return `{ title, subtitles }`. Four add a block on how they matched.

```js
await sdb.byImdb('tt0133093'); // or 133093, "133093"
await sdb.byTmdb(603, { type: 'movie' }); // or type: 'tv', with season and episode
await sdb.byTitle('the matrix'); // the top title only; adds `match`
await sdb.byReleasename('The.Matrix.1999.1080p.BluRay.x264-AMIABLE'); // adds `match`
await sdb.byInfohash('0123456789abcdef0123456789abcdef01234567'); // adds `torrent`
await sdb.bySubid(1775434752); // the title of one file; adds `subtitle`
```

Always give `type` with a TMDB id: films and shows are numbered separately.

### Narrowing to one episode

```js
await sdb.byImdb('tt0903747', { season: 1, episode: 1, lang: 'en', limit: 1 });
```

Leave out `episode` for the season, or both for the series.

- `title` describes the series and `subtitles` the episode. Do not show `title.subtitle_count` as the episode's count.
- The response does not repeat `season` or `episode`.

### Parameters

```js
await sdb.byImdb('tt0133093', {
  lang: 'en', // one code, or up to 16 comma separated
  format: 'srt', // srt, ass, ssa, sub, vtt, txt, smi, sami, mpl, tmp or usf
  sort: 'cues', // 'lang' | 'cues' | 'newest'
  limit: 50, // default 20, most 100
  offset: 0,
  response_class: 'standard', // 'minimal' | 'standard' | 'detailed' | 'full'
  season: 1, // every lookup except bySubid
  episode: 1,
  signal: controller.signal,
});
```

- These apply to `subtitles`. The `seasons` tree takes `limit` only.
- `limit` covers all codes in `lang` together, so one language can fill it. Make one request per language if you need each.
- The API never converts formats.

### response_class

| Value               | `title` has                                                                                                                                        |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `minimal` (default) | `imdb`, `tmdb_id`, `media_type`, `name`, `year`, `subtitle_count`, `subtitle_languages`                                                            |
| `standard`          | also `poster_path`, `backdrop_path`, `overview`, `original_title`, `release_date`, `genres`, `vote`, `runtime_min`, `tagline`, `original_language` |

### Errors

```js
import { SubtitleDbError, SubtitleDbAbort } from '@subtitledb/core';

try {
  await sdb.byImdb('tt98765432');
} catch (e) {
  console.log(e.message, e.status, e.code);
  // no title for imdb id 98765432   404   not_found
}
```

- A malformed id fails before any request: `status: 0`, code `bad_request`.
- An aborted `signal` throws `SubtitleDbAbort`, which is not a `SubtitleDbError`.
- 5xx, 429 and network failures are retried, after `Retry-After` if the server sends it.
- **An id can have subtitles but no known title.** That is not a 404: `title.name` is `''`. Check it before you show the list.

`backoffMs(attempt, retryAfter)` is exported for your own retry loop.

### Fetching the bytes

```js
const sub = bundle.subtitles.items[0];
const { text, format } = await sdb.fetchSubtitleText(sub); // as stored, not converted
```

Always use `download_url` as given. The file host can change.

`toVtt(text, format)` converts srt, ass and ssa. Others throw `ConvertError`.

### Health and artwork

```js
await sdb.health();
// { ok: true, store: 'up',
//   titles: 519754, indexed_subtitles: 10702424, tmdb_mappings: 160973 }

sdb.posterUrl('/abc.jpg'); // https://api.thesubtitledb.org/p/w342/abc.jpg
sdb.posterUrl('/abc.jpg', 'w780'); // https://api.thesubtitledb.org/p/w780/abc.jpg
sdb.posterUrl(null); // null
```

Artwork comes through our host, so you need no TMDB key.

### Client options

```js
createClient({
  apiBase: 'https://api.thesubtitledb.org',
  client: 'my-app/1.0', // your app's name, sent as a query parameter
  downloadClient: 'my-app/1.0', // the same for downloads; default `client`
  timeoutMs: 10000, // per attempt
  retries: 2,
  removeWatermark: false, // true, 'start' or 'end' leaves out our credit lines
  fetch: myFetch,
});
```

A download that is a web page or empty fails with `download_failed`.

### Caching your own lookups

```js
import { SingleFlightCache } from '@subtitledb/core';

const cache = new SingleFlightCache({ ttlMs: 300000, maxEntries: 200 }); // the defaults

await cache.resolve('tt0133093:en', () => sdb.byImdb('tt0133093', { lang: 'en' }));
```

Calls for the same key at the same time share one request. Failures are not cached. Also:
`get`, `set`, `pending`, `size`, `delete`, `clear`.

## Load patterns

### The player already exists

```js
const player = new Plyr('#video');
const handle = attachSubtitleDb(player, { languages: ['en'] });
```

### The player is created later, in code you control

Call `attachSubtitleDb` after you create it.

### The player is created later, in code you do not control

```js
import { observeSubtitleDb } from '@subtitledb/players';

const watcher = observeSubtitleDb({ languages: ['en'] });
```

Attaches to every video that appears. `watcher.handles()` lists them, `stop()` stops
watching, and `destroy()` also detaches.

It cannot reach Shaka, Bitmovin, THEOplayer or JW Player. Pass those to
`attachSubtitleDb` yourself.

### Attach fires before the player has mounted its video

Works: it starts when the video appears. After 15 seconds without one, `onError` gets an
`UnknownPlayerError`.

### The same page attaches twice

The second call returns the first handle, also for a wrapper or the `<video>` of the same
player.

### The source changes

Handled. Call `refresh()` only if the source was swapped without an event.

### The player is destroyed, or the route changes

Call `handle.destroy()`. Nothing does it for you, so a single page app leaks a session per
route without it.

### Server-side rendering

Browser only. Call it from a client-side effect.

### Multiple players on one page

Each has its own session, cache and `maxRequests`.

## Identification

Without a `hint`, each field comes from the first of these that has it:

1. `<video data-imdb-id>`, `data-tmdb-id`, `data-tmdb-type` (`movie` or `tv`), `data-title`, `data-year`, `data-season`, `data-episode`.
2. JSON-LD on the page, then `og:` metadata.
3. The file name in `currentSrc`.

A `hint` goes before all of them. For an episode, give its own IMDb id or the series':

```js
attachSubtitleDb(player, {
  hint: { seriesImdbId: 'tt0944947', season: 1, episode: 1 },
  languages: ['en'],
});
```

## What it costs

| Step    | When                                 | Requests                                     | Time                                 |
| ------- | ------------------------------------ | -------------------------------------------- | ------------------------------------ |
| Resolve | On attach and on every source change | One per language, more with `limit` over 100 | 79 to 137 ms each                    |
| Select  | When a subtitle is chosen            | One                                          | 166 to 237 ms, 28 to 63 ms if cached |

Measured on a desktop browser against the live API. Repeated resolves for the same media
are free.

## Failure modes

| What happens                                                     | What you see                                                         |
| ---------------------------------------------------------------- | -------------------------------------------------------------------- |
| No player found                                                  | `UnknownPlayerError` thrown                                          |
| The player must be passed as an instance, and was not            | `PlayerNotReachableError` thrown, a subclass of `UnknownPlayerError` |
| The player draws its own captions and its instance was not found | `handle.degraded` set, `onDegraded` once. `strict: true` throws      |
| The player removed or turned off the track                       | `onError`, about 1.5 s later                                         |
| The video never appears                                          | `UnknownPlayerError` to `onError` after 15 s                         |
| Nothing identifies the video, or no subtitles in your languages  | Empty candidates. `onResolved` still fires                           |
| API down, network error or timeout                               | `onError`, empty result                                              |
| `maxRequests` used up                                            | `onError`, no more requests                                          |

`resolve()` and `select()` never throw.

## Playback debugger

Reports how video plays on your site to the Debugger tab of the developer portal. For the
script tag, the key and the fields sent, see [cdn.md](cdn.md#playback-debugger). From source:

```ts
import { watch, watchPage } from '@subtitledb/debug';

const loadId = crypto.randomUUID(); // one per page load, shared by every call

const w = watch(video, { key: 'sdbg_...', loadId });
w.context({ imdb: 133093, player: 'videojs' }); // what is playing, if known
w.stop();

const page = watchPage({ key: 'sdbg_...', loadId }); // every video, now and later
page.stop();
```

## Limits

- **YouTube, Vimeo and Dailymotion embeds** cannot be reached.
- **Cross-origin video** works for subtitles, with no CORS setup. Transcription and auto sync need to read the audio.
- **JW Player and THEOplayer** are not tested against a real build. `handle.player.untested` says so.
- **Fluid Player** has no binding. Pass its `<video>`.
- **OpenPlayerJS** needs one line of CSS: [players.md](players.md).
- **Shaka** keeps our track after `destroy()` until its manifest unloads.
- **Captions in the player's own manifest** can show beside ours. Hide them through the player.

## Server SDK

[`@subtitledb/server`](../packages/server/README.md) is [auto sync](#auto-sync) and
[transcription](#transcription) without a browser, and it tells which film or episode a file is.
It runs on the processor, and needs Node 22 or newer and [ffmpeg](https://ffmpeg.org). Its
README has the calls, the options, the models and the command line.

A film is a path, or an address that ffmpeg can open, in any format that ffmpeg reads. Of several
soundtracks the one in `language` is heard, and else the default one. None of the calls rejects
over a film or a file: `status` says what became of it, and `error` why it failed. Only a
`signal` that is aborted makes one reject.

### Auto sync on a server

`sync` gives the [result](#auto-sync) that a page gets, without `by`, and needs no model. Sound
costs little here, so it hears more of it before it answers: 160 s for most files, and about 300 s
for one with a cut. A film of two hours takes 2 to 4 s and 200 MB of memory. On the 613 files that
the page was measured on:

| The file                  | Right before | Right after | Wrong, though it was sure |
| ------------------------- | ------------ | ----------- | ------------------------- |
| as found                  | 93%          | 96%         | 0%                        |
| seconds or minutes off    | 0%           | 98%         | 0%                        |
| at another speed          | 0%           | 99%         | 0%                        |
| with a scene cut or added | 0%           | 93%         | 4%                        |

Of 98 files of another film none was moved. Write `text` with `encoding`: a file that is in
neither UTF-8 nor UTF-16 then keeps every byte but its times.

### Which film it is

`identify` writes down what is said from the start of the film on, and asks SubtitleDB which of its
files begins like that, after 30 words and again after 60, 120 and 240. The file it gets has to go
on as the film does, so an episode is not taken for another one with the same opening. It gives up
after 15 minutes. The words are sent, and the sound is not.

Tried on 20 films and 5 episodes that it knew nothing about, 24 of them in English: `tiny` found
21, `base` 23, `small` and `parakeet` 24. None was taken for another title. About two minutes of
most were enough, and six of any. A film that opens with a song may not be found.

### Transcription on a server

`transcribe` goes over the whole film once with the model it is given, in windows of up to half a
minute that begin and end where nobody speaks. What is said in another language for a while is
written in that one, by every model but `parakeet`, which knows English alone.

| `model`    | Wrong words: English | German | Spanish | A minute of sound | Memory |
| ---------- | -------------------- | ------ | ------- | ----------------- | ------ |
| `tiny`     | 12%                  | 25%    | 20%     | 2.6 s             | 0.6 GB |
| `base`     | 10%                  | 15%    | 11%     | 5.4 s             | 0.8 GB |
| `small`    | 8%                   | 8%     | 7%      | 20 s              | 1.7 GB |
| `parakeet` | 7%                   |        |         | 3.4 s             | 0.7 GB |

The words are those of seven English films, a German one and a Spanish one, compared with their own
subtitles. The seconds are of one core of a server processor of 2021; `workers` share them out, and
the memory is with three.
