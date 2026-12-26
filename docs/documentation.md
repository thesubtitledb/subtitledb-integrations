# Integration guide

Everything a host page needs: the call, the options, and what happens under every way
a page can load a player.

- [Words used here](#words-used-here)
- [Install](#install)
- [A page that works](#a-page-that-works)
- [The call](#the-call)
- [Configuration](#configuration)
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

| Word         | Means                                                                                                                                                                       |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| binding      | The small piece of code that talks to one player. Detected for you.                                                                                                         |
| element path | Subtitles are added to the page's `<video>` as `<track>` elements.                                                                                                          |
| api path     | The player owns its text tracks, so subtitles go through the player's own API. Six players work this way: Video.js 8 and 10, Shaka, Vidstack, Bitmovin, THEOplayer.         |
| resolve      | Work out what is playing and ask the API which subtitles exist for it. No subtitle text is downloaded.                                                                      |
| candidate    | One subtitle that could be shown, with a score and a reason. A resolve returns a list of them.                                                                              |
| select       | Download one candidate, convert it if needed, and put it on screen.                                                                                                         |
| tier         | Which rung of the match ladder produced the answer, best first: an id you gave, then a series and episode number, then a title and year, then `manual` for nothing matched. |
| unrenderable | How many subtitles were dropped because the player cannot render that file format.                                                                                          |
| HI           | Hearing impaired: a subtitle that also writes out sounds, not only speech.                                                                                                  |
| the offer    | The candidate list a player is currently showing.                                                                                                                           |

## Install

If the page has no build step, there is nothing to install: one script tag from
`cdn.thesubtitledb.org` does the whole thing, and [cdn.md](cdn.md) is the shorter
guide. Everything below is for a page that does have one.

`@subtitledb/core`, the API client, is on npm as `npm i @subtitledb/core`, and so is what a
[server of your own](#server-sdk) needs. The player bindings are not on npm yet. Until they are, use the built files.

```bash
git clone https://github.com/thesubtitledb/subtitledb-integrations
cd subtitledb-integrations
npm install
npm run build
npm run vendor      # copies the built packages into examples/vendor
```

`npm run vendor` writes plain ES modules with no bundler step. Copy the folder your
page needs out of `examples/vendor`, then point an import map at it:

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

Every adapter imports `@subtitledb/core`, so map that one as well as the adapter you
use. In a bundler project, `npm install` the folders directly with a `file:` path
until the packages are published.

## A page that works

The whole thing, copy and paste, nothing left out. It plays a file and shows an
English subtitle for The Matrix without anybody clicking anything.

It is also a file in this repo, `examples/minimal.html`, and `e2e/minimal.spec.ts`
runs it in a browser against the live API and fails if no subtitle reaches the screen.
Documentation that does not run is documentation that has drifted.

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

Three things in there are doing the work, and leaving any of them out is the usual
reason nothing appears:

- `hint` says what is playing. Without it the page is searched for clues, which works
  but can be wrong. See [Identification](#identification).
- `languages` says which languages you want, best first. **Without it you get whatever
  the API returns first, which is alphabetical by language: ask for The Matrix with no
  languages and you get Arabic.**
- `autoSelect` puts one on screen. Without it the subtitles are offered and none is
  shown, because choosing is the viewer's or your UI's job. See
  [The handle](#the-handle).

## The call

```js
import { attachSubtitleDb } from '@subtitledb/players';

const handle = attachSubtitleDb(player, { languages: ['en', 'fr'] });
```

`player` is whatever you already have: a player instance, its container, or a bare
`<video>`. The binding is detected from the object's shape, never from a version
number or a global, so the same call works for Video.js, Shaka, Plyr, Vidstack,
DPlayer, Clappr, xgplayer, MediaElement.js, OpenPlayerJS, Media Chrome,
ArtPlayer, Bitmovin, Flowplayer, THEOplayer, JW Player, hls.js, dash.js and a plain
`<video>`. Nothing is imported from the player, so there is no dependency and no
version pinning.

Three packages, same function name, same options, same handle:

| Package                 | Use when                                                                                                                                      |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `@subtitledb/players`   | You have a player, or do not know which one. This is the default.                                                                             |
| `@subtitledb/html5`     | You know it is a bare `<video>` and want the smallest bundle.                                                                                 |
| `@subtitledb/artplayer` | ArtPlayer, when you want its own settings menu, or the `plugins: [...]` form. `@subtitledb/players` also handles ArtPlayer, without the menu. |

## Configuration

One object, the same on every player. There are no per-player option bags: a binding
either works it out from the player, or the setting lives here and applies to all of
them. `packages/players/test/uniform.test.ts` drives all sixteen bindings through
one frozen object and fails if any of them stops honouring it.

| Option                          | Default           | Meaning                                                                                                                              |
| ------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `languages`                     | none              | Preference order, best first. One search request per language.                                                                       |
| `hint`                          | inferred          | What is playing: `{ imdbId }`, `{ tmdbId, tmdbType }`, `{ seriesImdbId, season, episode }`, or `{ title, year, season, episode }`.   |
| `autoSelect`                    | off               | `true` picks the top candidate, `'locale'` the viewer's own language, a code like `'en-US'` pins one (matched on the base subtag).   |
| `hearingImpaired`               | off               | Prefer HI subtitles when ranking.                                                                                                    |
| `transcribe`                    | off               | On-device speech-to-text when the corpus has nothing. `true` for defaults, or an object; see [transcription](#transcription)         |
| `sync`                          | off               | Put the subtitle that is chosen in time with the film by itself. `true`, or an object; see [auto sync](#auto-sync)                   |
| `maxTracks`                     | 30                | Cap on how many subtitles are offered.                                                                                               |
| `convert`                       | on                | Convert srt, ass and ssa to WebVTT in the browser.                                                                                   |
| `formats`                       | the binding's own | What the player renders unaided. Anything else is converted.                                                                         |
| `limit`                         | 100               | Subtitles per language. The API sends 100 a request, so each further 100 is one more request per language, charged to `maxRequests`. |
| `cacheTtlMs`                    | 5 minutes         | How long a resolve is reused.                                                                                                        |
| `maxRequests`                   | 12                | Hard ceiling on network calls for the session's whole life.                                                                          |
| `apiBase`                       | public API        | Point at another SubtitleDB deployment.                                                                                              |
| `client`, `fetch`, `clientName` | none              | Bring your own transport. `clientName` is sent as a `client` query parameter.                                                        |
| `player`                        | detected          | Force a binding by name and skip detection.                                                                                          |
| `onResolved`                    | none              | Fires after every resolve, including one that found nothing.                                                                         |
| `onSelected`                    | none              | Fires when a subtitle has been fetched, converted and handed over, and again when auto sync has moved its lines.                     |
| `onError`                       | none              | Every non-abort failure. Errors never escape `resolve()`.                                                                            |

`formats` is the one default that is not the same everywhere, and it is a fact about
the player rather than a preference. Fifteen of the sixteen bindings declare
`['vtt']`, because a bare `<track>` takes WebVTT and nothing else. ArtPlayer declares
`['srt', 'ass', 'ssa', 'vtt']`, because it parses those itself, so it is handed the
file exactly as the API served it. `convert` then means one thing on all of them:
convert what this player cannot render. Setting `formats` yourself overrides both.

### Transcription

`transcribe` adds a fallback for a title the corpus has nothing for: the video's own
audio, transcribed on the device, offered as one more row in the picker. It is off by
default, and the invariant that makes it safe to leave on is that no model downloads
until a viewer selects that row. Offering it costs a placeholder in a menu and a
warm-up: the engine is fetched and compiled while the row is on screen, and a model a
past run left on the device is loaded, so the click pays for the first window alone.
The model download itself waits for the click.

```ts
attach(video, {
  transcribe: true, // every default: no-match, balanced, detected language
});

attach(video, {
  transcribe: {
    when: 'no-match', // 'no-match' (default), 'always', or 'off'
    quality: 'balanced', // 'fast', 'balanced' (default), or 'best'
    language: 'auto', // the audio's language, or 'auto' to detect it
    task: 'transcribe', // or 'translate', which targets English only
    model: 'auto', // one whisper.cpp model to run alone, or a URL to a ggml file
    models: undefined, // where the models come from; default HuggingFace
    source: undefined, // read the audio from here instead of the element
    status: true, // the small progress pill on the video; false hides it
    identify: true, // swap in a corpus file that holds the words; false keeps the transcription
    onState: (s) => {}, // warm, loading, listening, live, paused, complete, identified, error (below)
    onProgress: (p) => {}, // { phase: 'engine'|'model'|'transcribe', loaded, total }
  },
});
```

The engine is SubBot, WebAssembly run in workers: whisper.cpp, and a second one for
English. The first line is on screen about a second after the click with the models already
cached: the phrase at the playhead goes through the small model first, then the engine works
ahead of the viewer as fast as it can. Once it is half a minute ahead a second tier
downloads a bigger model and re-does every window with it, nearest the playhead first
and then from the start of the file, and its lines replace the first ones as they land. On
a device with under five cores the small model stops then, and comes back where the bigger
one is not sure of what it hears.
When every second is covered the complete WebVTT is handed to the player as the track's
file, so what the viewer picked is what fills, and what fills is finally a subtitle like
any other. The page's thread never decodes anything; every window is read, decoded and
transcribed in workers.

While it works, a small pill sits in the top corner of the video with a progress ring,
one word and the percentage: `Downloading`, `Starting`, `Listening`, `Transcribing` (the
share of the work done, which is twice over the file where the larger model takes part),
and `Ready` before it fades. Its x hides it for the rest of the
run. It needs no stylesheet. `status: false` turns it off, for a page that shows progress
itself from `onState`.

`identify` looks the first lines up in the corpus. Once the engine has heard 30 words
it sends them, with their times and the detected language, to
`POST /v1/subbot/identify`; with no match it asks again at 60 and at 120 words, then
leaves the transcription alone. A match is checked first: the words heard from 30 s
past the first line sent must agree with the file at the same moments (a show's theme
or intro can match another episode; its dialogue after does not). A match that fails
the check is dropped and not taken again. Once it passes, the transcription stops and
a file a person wrote takes its place on the track, shifted onto the video. When the viewer reads
another language (`languages`, else the browser's), that language's file of the same
title is fetched and lined up against the matched one by cue times, and shown instead;
if the corpus has none, the spoken-language file is shown. The pill ends on `Matched`,
the handed-over file is that file, and `onState` reports `identified`. Nothing is
looked up while translating. A lookup spends up to five requests of `maxRequests`.

`quality` picks the models. `fast` is Whisper's tiny model alone: fewest bytes (43 MB) and
cores. `balanced` adds a bigger one behind it: Parakeet (90 MB) when English is spoken, and
else Whisper's base model (82 MB). `best` runs the base model live, with Parakeet or else
Whisper's small model (264 MB) behind. A film with minutes of English and minutes of another
language takes both. Some devices stay with the first one, and download no
other: those with under 4 GB of memory, and of those with under five cores the slow ones,
iPhones and other touch screens that do not say how much memory they have, and browsers
older than Chrome 137, Firefox 153 or Safari 27.
`model` names one whisper.cpp model to run alone instead, `tiny.en-q8_0` or `base-q8_0`
say, or a URL to a ggml file. `models` is the directory they come from; the default is HuggingFace, which needs
a [wider CSP](cdn.md#on-device-transcription-and-auto-sync). A directory of your own holds
`ggml-tiny-q8_0.bin`, `ggml-base-q8_0.bin` and `parakeet-tdt_ctc-110m-Q4_K_M.gguf`; without
the last one the base model does English too.

Parakeet is NVIDIA's [Parakeet TDT-CTC
110M](https://huggingface.co/nvidia/parakeet-tdt_ctc-110m), in the [smaller
file](https://huggingface.co/handy-computer/parakeet-tdt_ctc-110m-gguf) that Handy Computer
made of it, both under [CC-BY-4.0](https://creativecommons.org/licenses/by/4.0/). A page that
names what it is built with should name it too.

`language` is detected by default, all through the film: what is said in another language for
a minute or more is written in that one. So are many shorter exchanges once there have been a
few; the others come out in the language around them. Set it when you know it, and all of the
film is written in that language; `pt-BR` is heard as `pt`, and a language Whisper does not know
is detected.
`translate` is Whisper's own and only ever targets English, so `autoSelect: 'locale'` on a
foreign film is not satisfied by it.

The audio comes from wherever the player gets it. A plain element is read from its source:
a file, or a URL that answers byte ranges. hls.js, dash.js and Shaka are read from their
manifest, which is the index the backfill needs. Pass the player object to `attach` where
you can; for a library this repo has no binding for (dash.js), attach the element and name
the player as `owner`. A player that has one of them inside, or an engine of its own, is
read through that one, or from the address it says it was given: Video.js, Vidstack,
ArtPlayer, DPlayer, Clappr, MediaElement, OpenPlayerJS, xgplayer, Flowplayer, Bitmovin, JW
Player and THEOplayer do one or the other. Plyr and a plain element know nothing of an
hls.js, dash.js or Shaka that the page set up itself. It is found as `window.hls` or
`window.player`, where the guides of hls.js and Shaka leave theirs; else name it as
`owner`, or give the address of the stream as `source`. Native HLS in Safari is read from
the playlist the element names.

Of several soundtracks the one the viewer listens to is heard, where the player tells which
that is, and else the default one. When they change to another, the transcription starts
over with that one; once it is complete, it is made again if it is on at the time. A corpus
file in the viewer's own language stays. Set `language` and the soundtrack in that language
is heard, whatever the viewer listens to. Of surround sound it is mostly the centre channel,
where a film has its talk. The containers read are MP4 (flat
and fragmented), Matroska and WebM, MPEG-TS, HLS and DASH; the codecs are what the
browser's own `AudioDecoder` takes, AAC, Opus, FLAC, MP3 and Vorbis among them. HLS
encrypted with AES-128 is read with the key its playlist names. AC-3, E-AC-3, DTS and
audio under DRM are reported as `unsupported_codec`, a live stream as
`unsupported_container`.

The requests are made by a worker, so they carry no `Referer`, no cookies for another
origin and none of the headers the page has its player add. When the host refuses them the
page asks instead, the way the player does, for the whole stream and not only for what the
player loads. With hls.js that goes through the player's own loader, so `xhrSetup` and a
loader of your own apply. With Shaka the page's request filters apply. For dash.js and a
plain element the page uses `fetch`, with cookies where `setXHRWithCredentialsForType` or
`crossorigin="use-credentials"` asks for them. A header added with dash.js 5's
`addRequestInterceptor` is copied from the player's next request to the same host, which
has to come within 20 seconds; before dash.js 5 it is not copied. A request is given up
when nothing answers it for 30 seconds, or when it takes over two minutes. When this way
fails too the error carries both answers. An address that works only once is not covered:
give `source` one that lasts.

`source` is the escape hatch for a media element whose own source a `fetch` cannot
read. A `<video>` plays a cross-origin file that carries no CORS header, but reading its
audio for transcription cannot: the browser blocks the read. archive.org is the textbook
case, its `/download/` URL redirects to a storage node that drops the header. Point
`source` at a CORS-readable copy of the same audio (archive.org serves one at `/cors/`)
and playback keeps its own URL while the transcription reads the copy.

`onState` reports what the engine is doing, for a page that shows it:

```ts
{ state: 'warm', model }                                  // before any select: engine ready, model in memory or not
{ state: 'loading', step: 'engine' | 'model' | 'audio', loaded, total }
{ state: 'listening' }                                    // ready, first window running
{ state: 'live', covered, heard, duration, language }     // below
{ state: 'paused' }                                       // captions turned off in the browser's menu
{ state: 'complete', cues }
{ state: 'identified', identified }                     // a corpus file replaced the transcription
{ state: 'error', error }
```

In `live`, `covered` is the seconds covered so far, and `heard` is where: a list of
`[from, to]` pairs in order, and after it one of what the bigger model has gone over as
well. There is no second list where that model takes no part: with `quality: 'fast'`, with
a `model` of your own, on a device that stays with the first one, or from when it could
not be loaded or went on failing. `language` is the one most of the film so far is in, and
`null` until that is known.

`identified` names the file shown: `sub_id`, `imdb_id`, `season`, `episode`, `lang`,
`shift_ms` (added to its cue times), and `matched_sub_id`, the spoken-language file
that held the words. The same object is on the loaded subtitle as `identified`.

`status` is the one piece of UI the engine draws itself, the pill described above. Turn
it off when the page shows `onState` its own way. The cues go through the element's own
text track and the browser renders them; a player that owns its captions and switches
the native track off gets an overlay instead.

### Auto sync

A subtitle file made for another release of a film starts seconds early or late, runs at
another speed, or slips where a scene was cut. `sync` finds out where the lines belong on
the film that is playing, and moves them. It is off by default and needs 0.9.17 or later.

```ts
// Every subtitle that is chosen, by itself.
attach(video, { hint, autoSelect: true, sync: true });

attach(video, {
  sync: {
    reference: undefined, // a subtitle of the same film that is on time, in any language
    source: undefined, // read the sound from here instead of the player's address
    onSync: (result, subtitle) => {}, // what became of every file, and which it was
  },
});

// The one that is on, from a button of your own. Works without the option.
const result = await handle.sync();

// A file of your own, with the script tag. No attach needed.
const result = await SubtitleDB.sync(player, file);
const result = await SubtitleDB.sync(player, file, { reference, source });
```

`file` is a URL, the text of the file, a `File` from an input, or the `<track>` that shows
it. A track gets the moved lines, and stays on or off as it was. srt, vtt, ass and ssa are
read, and `SubtitleDB.sync` answers in WebVTT. `reference` takes the same four. A URL has
to allow the page to read it (CORS) and to answer within 30 s. Bytes are read as UTF-8, or as
UTF-16 where the file says so, as a `<track>` does. Give the text itself of a file in another
encoding.

All three give the same result, and none of them rejects over a film or a file:

```ts
interface SyncResult {
  status: 'moved' | 'on-time' | 'unsure' | 'other-film' | 'failed';
  text: string; // the file: moved when `status` says so, otherwise as it came. '' when it could not be read
  format: string;
  offsetMs: number; // a line at t ms of the file belongs at rate * t + offsetMs of the film
  rate: number; // 1, or what the times of a file made at another speed are multiplied by
  parts?: { fromMs: number; offsetMs: number }[]; // where scenes were cut or added: each offset, and from where on the film
  removed?: number; // lines taken out: those of a scene that this film does not have
  confidence: number; // 0 to 1
  by: 'speech' | 'reference'; // what the file was compared with
  heard: number; // seconds of the film's sound that were listened to
  error?: Error; // with 'failed'
}
```

| `status`     | Meaning                                                                                                                                |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `moved`      | The file was off and has been moved.                                                                                                   |
| `on-time`    | It is within 0.3 s already. Left alone.                                                                                                |
| `unsure`     | Too little to go by: hardly any speech, or a file with few lines. Left alone.                                                          |
| `other-film` | The lines do not go with what is said, up to 5 minutes earlier or later. Left alone. About one right file in fifty is called this too. |
| `failed`     | The sound or the file could not be read. Left alone; `error` says why.                                                                 |

It compares the lines with where somebody speaks, not with what is said. So a translation
works as well as the original, and no speech model is loaded. About ten seconds of the sound
are read near both ends of the film, and more in between until enough of them agree: 40 to
70 s for most files, and about 200 s for one with a cut.

The sound is read in a worker, from where the player gets the film, the way
[transcription](#transcription) does it, with the same formats and the same limits. Only
parts of the film are fetched, so a plain file over 64 MB needs a server with byte ranges.
The player is not touched: nothing seeks, no second video plays, and it makes no difference
whether the film is playing.

The subtitle is on screen at once, as it came. Its lines move as soon as their place is sure.
After that the rest of the film is checked for cuts, and the lines behind one move again. The
player's menu is left alone: a subtitle that the viewer turned off, or left for another one,
gets its lines moved and stays off. Another `src` for the same film is compared again, and
when nothing sure can be said there the lines stay as they were.

With a `reference` nothing is listened to: the lines are compared with those of a subtitle you
know to be right, which is quicker, costs no sound and finds cuts better. A file that was put
in time is the reference for the next one on the same film.

Measured on 20 films and episodes in 9 languages, 613 files with a known answer. A file is
right when nine lines in ten are within half a second:

| The file                         | Right before | Right after | Wrong, though it was sure |
| -------------------------------- | ------------ | ----------- | ------------------------- |
| as found                         | 93%          | 96%         | 0%                        |
| seconds or minutes off           | 0%           | 98%         | 1%                        |
| at another speed                 | 0%           | 99%         | 0%                        |
| with a scene cut or added        | 0%           | 88%         | 7%                        |
| any of these, with a `reference` | 40%          | 97%         | 1%                        |

Of the 12 files with a cut that are not right, 5 were left as they came and 7 are right for a
part of the film. In the other 87 the exact place of the cut stays open: of a thousand lines
about 5 beside it are off, or taken out though somebody says them, and 20 in one file out of
ten. Of 98 files of another film 3 were moved, and with a `reference` none.

The first time costs 0.9 MB (the engine and its voice detector), which the browser keeps
and which [transcription](#transcription) uses too. The sound is
small where a stream has it apart from the picture, under 1 MB. In a plain file and in
MPEG-TS the picture between comes along, so 50 s of sound cost 50 s of the film. The tab
takes up to 250 MB more memory for the seconds it runs.

On a 10 Mbit/s line and a first visit, the lines of three films of 1 Mbit/s were right after
2 to 5 s where the sound comes apart, and after 4 to 12 s in MP4 and MPEG-TS. The latter take
longer the more a second of the film weighs. A later visit is a second or two quicker.

Shaka cannot take a track back that a page has added, so its own menu lists a moved file
again for each move, the right one last. THEOplayer has to load its film again for every
track: there the file is compared first and shown once, some seconds later. A site with a CSP
needs the [same directives](cdn.md#on-device-transcription-and-auto-sync) as for
transcription.

## The handle

```ts
handle.player; // { name, label, untested, via } - which binding, and how it was reached
handle.degraded; // null, or a player seen but not reached
handle.session; // the session underneath, if you want the client or the counters
handle.media(); // the element playing right now, read live
await handle.refresh(); // resolve again, e.g. after you changed the source yourself
handle.tracks(); // candidates on offer, in menu order
handle.current(); // the last ResolveResult, or null
await handle.select(c); // fetch, convert and show one candidate
await handle.sync(); // put the one that is on in time with the film
handle.destroy(); // remove tracks, revoke blob URLs, cancel in-flight work
```

The same handle from all four packages. It is declared once, in `@subtitledb/core`,
because three copies of it had already drifted apart.

`media()` is a call and not a captured element on purpose: a player that swaps its
element on a source change reports the new one here, and a reference taken at attach
time goes stale with no symptom other than the wrong answer.

`player.via` says which step of resolution answered: `named` when you passed
`player: '...'`, `instance` for the player itself, `ref` for a React or Vue
reference, `descend` for a framework wrapper, `ascend` when the player was reached by
climbing from its element, `element` for `@subtitledb/html5`, and `native` for a page
driving a bare element through hls.js, dash.js or anything else with no binding. It
is reported rather than inferred because "no player was found" and "no player was
looked for" are otherwise the same symptom.

Build your own menu from `tracks()`, or let the player's own captions menu show what
was published. `select()` is the only call that downloads a subtitle.

**A resolve on its own puts nothing on screen.** It offers subtitles; something has to
choose one. Either set `autoSelect`, or call `select()` when the viewer picks, or let
the player's own captions menu do it. A page that attaches, sees a full track list and
sees no text is working correctly and has not chosen yet.

The player's own captions menu counts as choosing. On the element path the offered
tracks are empty until something asks for one, so turning one on in the browser's or
the player's menu is taken as a request for that subtitle: the bytes are fetched and
it starts rendering, exactly as `select()` would. The one case that is not treated as
a choice is a track the browser switched on by itself while another one is already
rendering; that one is turned back off, because two enabled languages showing one
subtitle is a bug on screen and in the menu.

With `transcribe` on, the menu lists **AI subtitles** first, above the corpus files.
On an element with the browser's own controls, choosing Off in its captions menu
pauses the transcription; choosing AI subtitles again resumes it from the playhead,
with every line already made kept.

`@subtitledb/html5` differs in two ways, because it is the one package that already
knows which player it is talking to:

- `handle.player` is always `native`, with `via: 'element'`, since nothing was
  detected and nothing needed to be;
- it takes three extra options a bare element has no other way to express:
  `disabled` (add tracks disabled and let the browser or the host UI enable one,
  default true), `onTracks(tracks, candidates)` (the `<track>` elements were added or
  cleared, for a player that builds its own menu once at startup) and
  `onShow(track, index, loaded)` (a track has its bytes and is showing).

Everything else, the options and the rest of the handle, is the same call on every
package.

## What a resolve gives you

`onResolved`, `handle.current()` and `await handle.refresh()` all hand back the same
object. This is the whole of it.

```ts
interface ResolveResult {
  title: Title | null; // what we matched to, null if nothing matched
  candidates: Candidate[]; // ranked, best first, already filtered to renderable formats
  tier: MatchTier; // which rung matched: see the table below
  unrenderable: number; // subtitles dropped because the player cannot render the format
  blocked?: string; // a rung applied but the data is not there yet, e.g. tmdb ids
  hint: MediaHint; // the identity that was used, whether you passed it or not
  selected?: LoadedSubtitle; // only when autoSelect chose and fetched one
}

interface Candidate {
  subtitle: Subtitle; // the API row: language, format, release_name, cues, bytes, hearing_impaired
  score: number; // higher is better, comparable only inside one result
  reason: string; // why it ranked there, safe to show in a picker
}

interface LoadedSubtitle {
  candidate: Candidate;
  text: string; // the subtitle itself, converted already if it needed it
  format: string; // the format of `text`, not what the API stored
  convertedFrom?: string; // set when it was converted, naming the stored format
  synced?: SyncResult; // set when auto sync moved its lines
}
```

`tier` says how confident the match is, best first:

| `tier`          | Meaning                                                                                  |
| --------------- | ---------------------------------------------------------------------------------------- |
| `explicit-imdb` | You gave an IMDb id. Exact.                                                              |
| `explicit-tmdb` | You gave a TMDB id. Exact, but see [Limits](#limits).                                    |
| `series-imdb`   | You gave the series' IMDb id and none for the episode. Exact, with a season and episode. |
| `title`         | Matched by searching a title, and a year when there was one.                             |
| `manual`        | Nothing matched. `candidates` is whatever a plain search returned, or empty.             |

`unrenderable` is worth surfacing. If it is large and `candidates` is short, subtitles
exist and your player cannot render them: turn `convert` on, or widen `formats`.

A label for a candidate, the same one the adapters put on their tracks:

```js
import { candidateLabel } from '@subtitledb/core';
candidateLabel(candidate); // "English - HI - The.Matrix.1999.1080p.BluRay"
```

The viewer's languages as the codes the corpus files them under, best first, which is
what `autoSelect: 'locale'` asks for:

```js
import { localeLanguages } from '@subtitledb/core';
localeLanguages(); // ['pb', 'pt', 'en'] in a browser set to pt-BR, then en
```

The converter is exported too, for a page that fetches subtitle text itself:

```js
import { toVtt } from '@subtitledb/core';
const vtt = toVtt(srtText, 'srt'); // also 'ass' and 'ssa'
```

## Results without a player

If what you want is the URLs and metadata rather than a player wired up, `query` skips
the element entirely. It runs the same match and returns the ranked results, each with
a `url` and a lazy `load()` that fetches and converts on demand:

```js
import { query } from '@subtitledb/core';

const { results } = await query({
  hint: { imdbId: 'tt0133093' },
  languages: ['en'],
  convertTo: 'vtt', // and offsetMs, fps, encoding, cues; all applied on load()
});
const { text, format } = await results[0].load();
```

The CDN loader exposes the same thing as `SubtitleDB.query`, plus `get`, `toBlobUrl` and
`toTrack` helpers on top. See [the script tag](cdn.md#query-api).

## Query the API directly

`attachSubtitleDb` is a player binding wrapped around a client. The client is
exported on its own, for a page that wants the rows and not the captions menu.

```js
import { createClient } from '@subtitledb/core';

const sdb = createClient({ client: 'my-app/1.0' });

const bundle = await sdb.byImdb('tt0133093', { lang: 'en', limit: 1 });
```

Real response, `subtitle_languages` cut after its first rows:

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

Every one returns the same `{ title, subtitles }` bundle.

```js
await sdb.byImdb('tt0133093'); // 133093, "133093" or "tt0133093"
await sdb.byTmdb(603, { type: 'movie' }); // GET /v1/by-tmdb/movie/603
await sdb.byTitle('the matrix'); // free text, server picks the top title
await sdb.byReleasename('The.Matrix.1999.1080p.BluRay.x264-AMIABLE');
await sdb.byInfohash('0123456789abcdef0123456789abcdef01234567');
await sdb.bySubid(1775434752); // which title does this one file belong to
```

TMDB numbers films and shows separately, so a TMDB id goes with its type:
`/v1/by-tmdb/movie/:id`, or `/v1/by-tmdb/tv/:id` with an optional
`/season/:s/episode/:e`. `byTmdb(1396, { type: 'tv', season: 2, episode: 3 })` asks
`/v1/by-tmdb/tv/1396/season/2/episode/3`, and a season or episode alone implies `tv`.
The untyped `/v1/by-tmdb/:id` is kept for existing callers.

Four add a block saying how they resolved:

```js
(await sdb.byTitle('the matrix')).match;
// { name: 'The Matrix', imdb: 'tt0133093', score: 1 }

(await sdb.byReleasename('The.Matrix.1999.1080p.BluRay.x264-AMIABLE')).match;
// { sub_id: 7497274,
//   release_name: 'The.Matrix.1999.REMASTERED.1080p.BluRay.X264-AMIABLE',
//   score: 0.61, shared_tokens: 7 }

(await sdb.bySubid(1775434752)).subtitle;
// the subtitle row itself, alongside title: { imdb, name }

(await sdb.byInfohash(hash)).torrent;
// the torrent the hash belongs to
```

`byTitle` returns one title, not a ranked list. The server runs the matcher, so no
candidate list crosses the wire.

`byReleasename` puts the release in a query parameter rather than the path, because
release names carry dots and slashes.

### Narrowing to one episode

```js
await sdb.byImdb('tt0903747', { season: 1, episode: 1, lang: 'en', limit: 1 });
```

```json
{
  "title": {
    "imdb": "tt0903747",
    "tmdb_id": 1396,
    "media_type": "tv",
    "name": "Breaking Bad",
    "year": 2008,
    "subtitle_count": 362,
    "subtitle_languages": { "id": 125, "ar": 43, "fa": 41, "en": 36, "pt": 25 }
  },
  "subtitles": {
    "total": 36,
    "limit": 1,
    "offset": 0,
    "items": [
      {
        "id": 8900892,
        "language": "en",
        "format": "srt",
        "cues": 813,
        "duration_s": 3533,
        "bytes": 52009,
        "encoding": "utf-8-sig",
        "release_name": "Breaking Bad S01E01 Pilot.DVDRip.HI.cc.en.SNY",
        "hearing_impaired": false,
        "fps": 29.97,
        "added_at": "2021-12-06T17:43:31Z",
        "download_url": "https://api.thesubtitledb.org/get/8900892"
      }
    ]
  }
}
```

Two things to read carefully. The response does not echo `season` or `episode` back,
so a caller that forgets which one it asked for cannot recover it from the bundle.
And `title` describes the **series** (`media_type: 'tv'`, 362 files across 13
languages) while `subtitles` describes the **episode** (36 English). Do not render
`title.subtitle_count` as the count for the episode on screen.

Drop `episode` to get the season, drop both to get the series.

### Parameters

```js
await sdb.byImdb('tt0133093', {
  lang: 'en', // one code, or up to 16 comma separated
  format: 'srt',
  sort: 'cues', // 'lang' | 'cues' | 'newest'
  limit: 50, // API defaults to 20, caps at 100
  offset: 0,
  response_class: 'standard', // 'minimal' | 'standard' | 'detailed' | 'full'
  season: 1, // every lookup except bySubid
  episode: 1,
  signal: controller.signal,
});
```

`limit` and `offset` page the `subtitles` bucket, not the title.

`lang` and `format` filter a bundle's own `subtitles` page at every scope. The
`seasons` tree is not filtered, so a client that ranks a whole series filters it locally.

`format` takes one stored format: srt, ass, ssa, sub, vtt, txt, smi, sami, mpl, tmp or
usf. The API never converts. The players convert srt, ass and ssa to WebVTT in the browser.

One shared `limit` covers every code in a `lang` list, filled in the API's order, so
`lang: 'fr,en'` with `limit: 100` can come back 100 English and no French. Issue one
request per language instead when the order matters.

### response_class

How much TMDB metadata rides on `title`:

```js
(await sdb.byImdb('tt0133093', { response_class: 'minimal' })).title;
// imdb, tmdb_id, media_type, name, year, subtitle_count, subtitle_languages

(await sdb.byImdb('tt0133093', { response_class: 'standard' })).title;
// the same, plus poster_path, backdrop_path, overview, original_title,
// release_date, genres, vote, runtime_min, tagline, original_language
```

The API defaults to `minimal`. Ask for `standard` only if you are drawing artwork or
a synopsis, because it is the expensive half of the response.

### Errors

```js
import { SubtitleDbError, SubtitleDbAbort } from '@subtitledb/core';

try {
  await sdb.byInfohash('0123456789abcdef0123456789abcdef01234567');
} catch (e) {
  e instanceof SubtitleDbError; // true
  console.log(e.message, e.status, e.code);
}
```

```text
no title mapped to that infohash   404   not_found
```

A malformed id never leaves the process, and comes back with `status: 0`:

```js
await sdb.byImdb('nope');
// SubtitleDbError: not an imdb id: nope   (status 0, code bad_request)
```

An IMDb id the index does not know answers 404:

```js
await sdb.byImdb('tt98765432');
// SubtitleDbError: no title for imdb id 98765432   (status 404, code not_found)
```

An id with subtitles filed under it but no title behind them does **not** 404. It
answers with `name: ''`, `tmdb_id: null` and those rows:

```js
(await sdb.byImdb('tt9999999')).title;
// { imdb: 'tt9999999', tmdb_id: null, media_type: null, name: '',
//   year: null, subtitle_count: 24, subtitle_languages: { id: 10, en: 6, ... } }
```

So check `title.name` before you trust the list. This is the single easiest way to
show a viewer subtitles for the wrong film.

Only 5xx, 429 and transport failures retry. The API sends no 429; a proxy in front of it may. An overloaded API answers 503 with Retry-After, and the retry waits that long. `SubtitleDbAbort` is what an aborted
`signal` throws, and it is not a `SubtitleDbError`.

Retry spacing is exported, if you are building your own loop:

```js
import { backoffMs } from '@subtitledb/core';

backoffMs(0, null); // ~150, then ~300, ~600 as the attempt number rises
backoffMs(0, '5'); // 5000   a Retry-After header wins outright
```

### Fetching the bytes

```js
const sub = bundle.subtitles.items[0];
const { text, format } = await sdb.fetchSubtitleText(sub);

format; // 'srt'
text.length; // 110190
```

It follows `download_url` exactly as the API returned it, and returns the stored
format untouched. Building a files-host URL yourself is a bug with a long fuse: the
`/get/` redirect exists precisely so that host can move.

Convert it yourself if the player needs WebVTT:

```js
import { toVtt } from '@subtitledb/core';

toVtt(text, format); // 'srt', 'ass' and 'ssa' in, WebVTT out
toVtt(text, 'sub'); // ConvertError: cannot convert sub to vtt
```

### Health and artwork

```js
await sdb.health();
// { ok: true, store: 'up',
//   titles: 519754, indexed_subtitles: 10702424, tmdb_mappings: 160973 }

sdb.posterUrl('/abc.jpg'); // https://api.thesubtitledb.org/p/w342/abc.jpg
sdb.posterUrl('/abc.jpg', 'w780'); // https://api.thesubtitledb.org/p/w780/abc.jpg
sdb.posterUrl(null); // null
```

`posterUrl` proxies TMDB artwork through our host, so a page needs no TMDB key and
leaks no viewer to a third party.

### Client options

```js
createClient({
  apiBase: 'https://api.thesubtitledb.org',
  client: 'my-app/1.0', // a query param, not a header: no CORS preflight
  timeoutMs: 10000, // per attempt, so the budget is this times retries + 1
  retries: 2,
  fetch: myFetch, // injected for tests
});
```

`client` is a query parameter on purpose. A custom header makes the browser issue a
preflight before every new path, and an attribution string is not worth a round trip.
The subtitle download carries it too, or `downloadClient` in its place when that is set.

`removeWatermark: true` (or `'start'`, `'end'`) sends `remove_watermark` on the subtitle
download, so the API leaves out the site and credit cues stamped on either end of the
file. Off by default.

A download is read only from the API's own hosts, and a web page or an empty body is
refused with a `download_failed` error rather than handed on as a subtitle.

### Caching your own lookups

`SingleFlightCache` is the TTL cache the session uses. `resolve` is the method that
matters: concurrent callers for one key share a single request.

```js
import { SingleFlightCache } from '@subtitledb/core';

const cache = new SingleFlightCache({ ttlMs: 300000, maxEntries: 200 });

const load = () => sdb.byImdb('tt0133093', { lang: 'en' });

const [a, b] = await Promise.all([
  cache.resolve('tt0133093:en', load),
  cache.resolve('tt0133093:en', load),
]);

a === b; // true, and load ran once
```

A page with several players, or a player that fires `ready` twice, would otherwise
issue the same lookup several times in a few milliseconds. A rejection is never
cached, so a blip does not become a TTL-long outage for that key.

The rest is an ordinary map:

```js
cache.get('k'); // undefined once the TTL has passed
cache.set('k', v);
cache.pending('k'); // is a call for this key already in the air
cache.size;
cache.delete('k');
cache.clear();
```

`ttlMs` defaults to 5 minutes and `maxEntries` to 200, evicting the oldest write
first.

## Load patterns

The order a page loads in is not something an integration gets to decide, so all of
these are tested in `packages/players/test/lifecycle.test.ts` rather than assumed.

### The player already exists

```js
const player = new Plyr('#video');
const handle = attachSubtitleDb(player, { languages: ['en'] });
```

Resolve starts immediately if the media is ready, otherwise on the player's first
`loadedmetadata` or `loadstart`. No click, no wait. The five players that own
their text tracks resolve on attach instead: three of them have no ready event to
subscribe to, so waiting for one means never resolving at all.

### The player is created later, in code you control

Call `attachSubtitleDb` after you construct it. That is all.

### The player is created later, in code you do not control

```js
import { observeSubtitleDb } from '@subtitledb/players';

const watcher = observeSubtitleDb({ languages: ['en'] });
```

Watches the document for videos, works out what owns each one, and attaches once per
player. Covers a tag-manager script that runs before the page's own, a single page
app that builds a player on a route change, a feed that mounts one per card on
scroll, and a CMS embed with no integration point at all. `watcher.handles()` lists
what it attached, `stop()` stops watching, `destroy()` stops and tears down.

It reaches the player object where the page makes that possible: a custom element
player is the element (Vidstack, Media Chrome), and Video.js, Plyr and
MediaElement.js leave a back reference on or near their element. Shaka, Bitmovin,
THEOplayer and JW keep their player entirely in JavaScript with nothing pointing
back, so a watcher only sees their `<video>`. Those four hide native tracks, so pass
the instance to `attachSubtitleDb` yourself.

### Attach fires before the player has mounted its video

Supported, and the common case: `new Plyr(el)` returns before its media is in place,
a framework effect runs before layout, a lazy player mounts on scroll. The handle is
returned immediately and starts working when the element appears; `refresh()` called
in the meantime resolves once it does. Nothing is requested until then, so an attach
that is destroyed first never opens a session at all.

If no element appears within 15 seconds the handle reports an `UnknownPlayerError`
through `onError` and stays inert. It does not throw: a page that never mounted a
player is not a crash.

### The same page attaches twice

The second call returns the first handle. A script tag included twice, a component
that mounts twice under StrictMode, a route that re-runs its setup on the way back:
all of them are one session, one set of tracks, one download on select. Call
`destroy()` to release the player, after which attaching gives a fresh handle.

"The same player" means the same player however you name it. A wrapper, the instance
inside it, and the media element underneath all answer with one handle, and so do
`@subtitledb/players` and `@subtitledb/html5` when they are pointed at the same
video. Under Vue this is the difference between one session and two: two proxies of
one player are not the same object, so identity is taken after the wrapper has been
unwrapped rather than before.

### The source changes

A new file, a next episode, a quality switch: re-resolution is automatic on
`loadedmetadata`, `loadstart` and `emptied` for element-based players, and on the
player's own source event for those that have one. The offer is only rebuilt when it
actually changed, so a subtitle the viewer is watching survives the events a player
fires after a selection.

`refresh()` is there for the case nothing observable happened, for example a source
swapped in place with no event.

### The player is destroyed, or the route changes

Call `handle.destroy()`. It removes the tracks it added, revokes its blob URLs,
cancels in-flight requests and disposes the session. An observer's `destroy()` does
that for everything it attached.

Nothing is destroyed for you: a handle whose player is gone will not throw, but it
does hold its session, so a single page app that never calls `destroy()` leaks one
session per route.

### Server-side rendering

`attachSubtitleDb` touches `document`, `Blob` and `URL.createObjectURL`, so call it
from a client-side effect, not during render. The package is browser-only by design.

### Multiple players on one page

Independent sessions, one per player, each with its own budget and cache. They do not
share a request budget, so ten players are ten budgets.

## Identification

With no `hint`, identity is assembled from these sources in order. It is a merge,
not a race: each field is taken from the first source that has one, so a page that
names the title in its metadata and the year in the filename ends up with both.

1. `hint`, when you pass one.
2. `<video data-imdb-id>`, `data-tmdb-id`, `data-tmdb-type` (`movie` or `tv`), `data-title`, `data-year`, `data-season`, `data-episode`.
3. JSON-LD on the page, then `og:` metadata.
4. The release filename in `currentSrc`.

Every binding does this identically, including the ones with their own text-track
engine. If you know what is playing, pass `hint` and skip the guessing:

```js
attachSubtitleDb(player, { hint: { imdbId: 'tt0133093' }, languages: ['en'] });
```

Pass `languages` with it. `hint` says which film; `languages` says which subtitles of
it you want. With no `languages` the API returns its own default order, which is
alphabetical by language, so this same call without the second key offers Arabic.

An episode resolves by its own IMDb id, or by its series' IMDb id with the season and
episode, which is what a page that knows only the show has:

```js
attachSubtitleDb(player, {
  hint: { seriesImdbId: 'tt0944947', season: 1, episode: 1 },
  languages: ['en'],
});
```

## What it costs

Two phases, deliberately split.

**Resolve** is eager: it runs on attach and on every source change, costs one search
request per configured language, and downloads no subtitle bytes. Duplicate resolves
for the same media are collapsed and are not charged to `maxRequests`. A `limit` past
100 reads further pages of a language that holds more, one request each, and the
budget is charged for every page the limit could take.

One request per language used to be forced by the API: `lang` took a single ISO
code, a comma separated list was accepted and silently ignored, and the default
`sort=lang` then answered with the alphabetically earliest languages instead, so a
page that asked for English with a list got Arabic and believed it worked. `lang` now
takes up to 16 comma separated codes, so the fan-out is a cost this library chooses
rather than one it is forced into. It stays, because each per-language request is
small and separately cacheable, and because collapsing it changes behaviour in four
language ports at once.

`lang`, `format`, `sort`, `limit` and `offset` apply to a bundle's own `subtitles`
page at every scope, including the show-level page of a series root and the
season-pack page of a season drill. A season drill's `seasons` holds that season alone.
The `seasons` tree takes `limit` only,
which caps every season and episode page; the other filters do not reach it, so drill
to `/season/:s/episode/:e` when an episode's files have to be filtered.

**Select** is lazy: one request, one conversion, one blob URL. It happens when the
viewer picks a subtitle, or immediately when `autoSelect` is set.

Measured against the live API from a desktop browser, each player in a cold
browser context: resolve is 410 to 554ms from navigation to a rendered track
list, of which the parallel language requests are 79 to 137ms each and the rest
is page load and the player's own readiness. Selection is 166 to 237ms for a
52.8KB file, covering the redirect, the download, the conversion and the
browser's parse, and 28 to 63ms once the browser holds the file.

`onResolved` fires more than once on the element path. How many times depends on the
player and the browser: a media element fires several events that mean the source
changed, and most players fire their own on top. The repeats are collapsed by the
cache, cost no request, and carry the same candidates, so a menu built from
`onResolved` can be rebuilt each time without flicker or extra traffic. Do not count
them, and do not put anything in that callback that must run once.

## Failure modes

| What happens                                                                                        | What you see                                                                                        |
| --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| No player can be identified                                                                         | `UnknownPlayerError` thrown from `attachSubtitleDb`                                                 |
| A player that renders nothing from a native track is on the page and its instance cannot be reached | `PlayerNotReachableError` thrown, naming the player. A subclass of `UnknownPlayerError`             |
| A player whose subtitles are DOM children is on the page and its instance cannot be reached         | Nothing thrown. `handle.degraded` is set and `onDegraded` fires once. `strict: true` makes it throw |
| A player took the track away, or turned it off, after it was shown                                  | `onError`, about 1.5 seconds after selection, once                                                  |
| Player identified, media never mounts                                                               | `UnknownPlayerError` passed to `onError` after 15s                                                  |
| Nothing identifies the media                                                                        | A resolve with no candidates. `onResolved` still fires                                              |
| The title has no subtitles in your languages                                                        | Same: an empty candidate list, not an error                                                         |
| API down, network error, timeout                                                                    | `onError`, and an empty result. Nothing throws                                                      |
| Request budget exhausted                                                                            | `onError`, and no further requests from that session                                                |

Errors never escape `resolve()` or `select()`. A page that ignores `onError` degrades
to no subtitles rather than to a broken player.

## Playback debugger

The script tag's `debug_key` option and `SubtitleDB.debug()` report how video plays on
your site to the Debugger tab of the developer portal. [cdn.md](cdn.md#playback-debugger)
covers the key, both calls, every field sent and what is stored in the browser.

From source, the same code is `@subtitledb/debug`:

```ts
import { watch, watchPage } from '@subtitledb/debug';

const loadId = crypto.randomUUID(); // one per page load, shared by every call

const w = watch(video, { key: 'sdbg_...', loadId });
w.context({ imdb: 133093, player: 'videojs' }); // what is playing, when you know
w.stop(); // a last report, then let go of the element

const page = watchPage({ key: 'sdbg_...', loadId }); // every video, now and later
page.stop();
```

`loadId` is anything with 16 hex characters once dashes are removed, which a UUID
is. Watching an element twice returns the first watch.

## Limits

- **Hosted embeds cannot be reached.** A YouTube, Vimeo or Dailymotion iframe is
  cross-origin, so no page-side plugin can add a track to it. See docs/players.md.
- **Cross-origin video elements** still work: subtitles are fetched by this code and
  handed over as a same-origin blob, so no CORS configuration is needed on your CDN.
- **JW Player and THEOplayer are unverified against a real build.** Both bindings are
  written to the documented API but neither can be exercised without a licence, and
  `handle.player.untested` says so at runtime.
- **Fluid Player has no binding.** Its instance exposes no reference to its media
  element, so pass the `<video>` instead and the native binding takes it.
- **A player that renders captions from its own manifest** may show both its track
  and ours. Use its API to hide the original, or read the candidates from
  `onResolved` and drive `select()` yourself rather than publishing a list.
- **OpenPlayerJS renders nothing it did not know about at construction.** It hides
  the browser's cue container in its own stylesheet and draws captions from a list
  it snapshots at startup. The track is published, showing and parsed, and the
  screen stays empty. One line of CSS in the host page fixes it; docs/players.md
  has it.
- **Shaka keeps the track after destroy.** It has no public removal for a
  side-loaded track and drops them when the manifest unloads, so `destroy()` takes
  back what it can everywhere else and leaves Shaka's in place.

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
