# SubtitleDB browser extension

Subtitles from TheSubtitleDB on any video in Chrome 116+ and Firefox 142+, and AI
subtitles made on the device by SubBot when there are none.

Open it on a page with a video. It finds the video, including one in an iframe or a
shadow root, guesses what is playing from the player, the page's metadata, the
tab title or the heading beside the player, and searches the API. Typing a title suggests films and shows with their
posters; a show then offers its seasons and episodes. Each file gets a match score from
0 to 100: its length against the video's, and its release name against the video's file
name. Pick a file and it is drawn over the video, in
fullscreen too. A file from the computer works the same way.

A bar at the top of the video, shown while the mouse moves over it, does the same without the
popup. It comes by itself when a film plays: a video of five minutes or more that takes up a
good part of the window. Until then only a small script waits on a page. Without a subtitle it
offers "Auto identify video" and "AI transcription", and tells how far either is. With one it
moves the lines in half-second steps, puts them in time ("Auto sync"), resizes them, and hides
or removes them. It fades 2.5 s after the mouse stops and 0.6 s after it leaves the video. Its
cross closes it for that video, for as long as the tab is open; Settings turns it off for all,
and turned on again it is back everywhere. The style page has
presets, font, weight, size, text and background colour, text edge, background opacity
and height; they apply on every site. Settings has the theme (dark by default, light, or
following the system), the interface language, hearing-impaired text (shown or removed)
and the bar.

The interface is in 23 languages: en ar de es fr he hi id it ja ko nl pl pt_BR pt_PT ro
ru sr tr uk vi zh_CN zh_TW, Arabic and Hebrew right to left. It follows the browser's
language unless Settings names one.

Two subtitles can be shown at once, in two languages. With one on screen, pick a second
language (or load a second file) under it. The extension takes the files that best fit
the video and the first file's release, times them to the first one and keeps the first
that matches, trying three at most. The language is remembered: the next film gets its
second subtitle as soon as the first is picked. The second one has its own sync, hide and
remove, and its own position (below or above the first, or at the top of the video), size
and colour on the style page. It can be blurred until the mouse points at it or the video
is paused. The bar on the video swaps the two, hides the second one, and goes back to the
start of the line being said, or of the one before when pressed again. A
protected player may stop when it is seeked from outside, so that last button is left out there. AI subtitles
cannot be paired: starting them takes both off.

Files for two languages are often made from different releases, so the second is put in time
by the first with [auto sync](../autosync/README.md): the shift, the frame rate (film, PAL and
NTSC) and any place where the shift changes part way through. The popup says "Check
timing" when the two files do not agree, and shows the second one as its file has it.

A subtitle belongs to the video it was picked for. When the page puts an ad or the next
video in the same player, nothing is drawn, and what was running for the one before stops. The film is known again after the ad by its
length, on the same page address. A file picked while an ad plays is for the film after it.

"Auto identify video" names a film the page does not: SubBot's small model (44 MB, downloaded
once) writes down what is said on the device, and `/v1/by-cues` tells which film
begins like that. Only the written lines are sent, never the sound. The file is then
put on the video, in time, in the viewer's language when there is one. The corpus is
indexed by how films begin, so it listens from the start, for ten minutes at most. A
video served as a file is read ahead, and so is the playlist the player has fetched. Any
other is played from the start, muted, under a still picture of where the viewer was, and
put back there after: at four times the speed, which is as fast as words can still be told,
and at sixteen where nobody speaks. An episode is taken only once its later lines fit too, as a show's
episodes open alike. A protected video cannot be heard, and Firefox can only read files.

While it runs, the popup lists the steps: the model and its download, how far it has listened,
the words so far with the last line, and the lookups.

"Auto sync" puts the subtitle on screen in time with the sound, with the engine of the CDN
loader: [auto sync](../autosync/README.md) hears where somebody speaks in a few short
stretches, without the speech model. A player that feeds the video itself is played at eight
times the speed under a still picture, a minute at a time where the lines tell most, no
further ahead than a player is likely to have. A file that cannot be placed surely stays as it
is.

"AI transcription" runs SubBot, the same code as the site and the CDN loader, inside the
extension. It needs a video served as a file over http(s). A site that feeds the video
itself (a `blob:` address) has no file to read ahead in, so it is not offered there.

## Install

- Chrome, Edge, Brave: from the
  [Chrome Web Store](https://chromewebstore.google.com/detail/ankammblafmhonfkldccpmdpamgfnmcd).
  Each release reaches the store by itself, after Google reviews it.

From a release (`extension-v*` on the releases page):

- Chrome: unzip `subtitledb-chrome-<v>.zip`, open `chrome://extensions`, turn on
  Developer mode, Load unpacked, pick the folder.
- Firefox: open `about:debugging#/runtime/this-firefox`, Load Temporary Add-on, pick
  `subtitledb-firefox-<v>.xpi`. It stays until Firefox restarts; a permanent install
  needs the copy signed by addons.mozilla.org.

## How it works

`spot.js` is on every page. It does nothing but wait for a film to play, and then has
`background.js` inject `content.js` and `ai.js` into that frame. The popup injects them into
every frame of the tab, and calls them through `scripting.executeScript`. Nothing is sent
anywhere before the viewer asks for something, and no website is named in the code.
The content script lives in the extension's isolated world, so the page cannot see or
call it.

| File                          | Does                                                                                                                                                |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/popup.ts`                | the popup: video picker, search and suggestions, seasons and episodes, results, sync, style, settings, AI subtitles                                 |
| `src/titles.ts`               | suggestions (`/app/search/suggest`), a show's seasons (`/v1/by-imdb`), poster addresses                                                             |
| `src/fit.ts`                  | the match score; pure                                                                                                                               |
| `src/hi.ts`                   | hearing-impaired text out of a line; pure                                                                                                           |
| `src/i18n.ts`                 | `static/locales/<lang>.json`, read by the popup itself so Settings can switch language; `static/_locales` holds only the store name and description |
| `src/content.ts`              | per frame: lists the videos, guesses the title, draws the overlay                                                                                   |
| `src/overlay.ts`              | a closed shadow root over the video's rectangle, with the bar; a text track when the video itself is fullscreen                                     |
| `src/spot.ts`, `src/film.ts`  | waits for a film to play, and what counts as one                                                                                                    |
| `src/background.ts`           | puts the bar on that film                                                                                                                           |
| `src/names.ts`, `src/hint.ts` | title, season and episode from the player, then page metadata, then the tab title                                                                   |
| `src/ai.ts`                   | SubBot through a core session, as the loader runs it                                                                                                |
| `src/find.ts`                 | names a film by its first lines                                                                                                                     |
| `src/sound.ts`                | its sound: read out of the file, or taken from the player as it plays                                                                               |
| `src/streams.ts`              | the playlists the page has fetched                                                                                                                  |
| `src/stretches.ts`            | which minutes of a player to play for auto sync                                                                                                     |
| `src/worker-host.ts`          | `worker.html`, the hidden frame SubBot's workers run in, in the extension's origin                                                                  |
| `src/api.ts`                  | client name `chrome-extension` or `firefox-extension`, and a User-Agent naming the extension                                                        |

SubBot's workers run in `worker.html` so their fetches carry the extension's host
access and its model cache is shared by every site. The frame is in the page, so it
starts a worker only for a token the content script sent it through `runtime`
messaging, which page scripts cannot reach. A page sent with
`Cross-Origin-Embedder-Policy` lets the frame start a worker only when the extension's own
files carry that header too, which `cross_origin_embedder_policy` in the Chrome manifest
gives them.

The API sees `client=chrome-extension` or `client=firefox-extension` on every request
and download, and a User-Agent ending `TheSubtitleDB-Extension/<v> (chrome)` or
`(firefox)`: set on each fetch in Firefox, and by a `declarativeNetRequest` session rule
in Chrome, which does not let a fetch set it.

Every download asks for `remove_watermark=true`, so the site and credit lines some
files carry at either end are not drawn over the video.

A new interface string goes in `static/locales/en.json` and every other locale file in
the same change; `test/features.test.ts` fails when a locale is missing a key or a
`$1` placeholder.

## Build and test

```bash
node build.mjs            # dist/chrome, dist/firefox and the two archives
npm test                  # unit tests
npm run e2e               # Chromium, the Chrome build, against the live API
npm run e2e:firefox       # Firefox and geckodriver, the Firefox build
npm run icons             # static/icons from scripts/icons.mjs
```

`e2e:firefox` takes `FIREFOX_BIN` and `GECKODRIVER` (geckodriver 0.36 or newer). CI runs
all of it in `.github/workflows/extension.yml`, only when the extension, `packages/core/src`,
`packages/autosync/src` or `packages/subbot` changes.
