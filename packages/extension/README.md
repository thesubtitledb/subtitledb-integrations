# SubtitleDB browser extension

Subtitles from TheSubtitleDB on any video in Chrome 122+ and Firefox 142+, and AI
subtitles made on the device by SubBot when there are none.

Open it on a page with a video. It finds the video, including one in an iframe or a
shadow root, guesses what is playing from the player, the page's metadata, the
tab title or the heading beside the player, and searches the API. Typing a title suggests films and shows with their
posters; a show then offers its seasons and episodes. Each file gets a match score from
0 to 100: its length against the video's, and its release name against the video's file
name. Pick a file and it is drawn over the video, in
fullscreen too. A file from the computer works the same way.

At the left edge of the player there is a small label while the mouse moves over the video: one or
two words on what is going on, "AI transcription" say, or "First line at 0:29". Where the player has
black beside the picture it stands there. Pointed at, or pressed on a touch screen, it opens a menu that
does the same as the popup, with a word on every button. It is there by itself when there is a film, playing or not:
a video of two minutes or more that takes up a good part of the window. Until then there are only two
small scripts on a page. The label can be dragged anywhere on
the video, with its menu, and stays there until the page is loaded again. Pressed twice it opens the
search, ready to type. The X beside the label closes it for this video. A title that does not fit
goes to its end while the mouse is on it. The lines are dragged by their words to where they are not
in the way, stay there for the page, and go back when they are pressed twice. The menu has "Search", "Auto identify video", "AI transcription" and "AI
translation", what runs with "Stop", the subtitle style, and with a subtitle on its timing in half-second
steps, "Auto sync", its size, and hiding or removing it. All of it fades 2.5 s after the mouse stops and
0.6 s after it leaves the video. While something runs, a mouse that rests on the menu keeps it for 8 s.
The popup says the same as the label, and follows what is done on the video.
"Details", while something runs, opens how far it is under that: the film as a strip with what was
listened to and where somebody speaks, each model, how soon the first line came, the speed and the
language, each only where it is known. "Close for this video" takes the
subtitle off as well, for as long as the tab is open; Settings turns the label off for all,
and turned on again it is back everywhere. The style page has
presets, font, weight, size, text and background colour, text edge, background opacity
and height; they apply on every site. Settings has the theme (dark by default, light, or
following the system), the interface language, hearing-impaired text (shown or removed)
and the label.

"Search" opens a field in the menu's place, with the titles and their posters under it, and the language
to look in at its end, as in the popup. Another language there gets the subtitle that is on in that one. A film's
best fitting file goes on at once; a show asks for its season and episode first. Arrow keys, Enter
and Escape work, and nothing that is typed there reaches the player. It closes by itself when the
player is pressed. The number beside a title is how
many subtitles it has in that language: a press on it, or the right arrow key, lists them under the title, the best
fitting one first, each by what it was made from (Blu-ray, Web, TV, DVD) where its name tells, with "With sounds" where it also writes
down what is heard. After a pick from that list the search opens with it again, to try another. The popup lists them
the same way once a title is picked.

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
is paused. The menu on the video has the same choice of a second language. It swaps the two, hides the second one, and goes back to the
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
once for all sites) writes down what is said on the device, and `/v1/by-cues` tells which film
begins like that. Only the written lines are sent, never the sound. The file is then
put on the video, in time, in the viewer's language when there is one. The corpus is
indexed by how films begin, so it listens from the start, for ten minutes at most. It asks after
a line or two and again with more words, eight times at most, until the API is confident enough
and the file says at least half of what was heard at that moment. An episode is put on at once
too, but as a show's episodes may open alike it goes on listening, and takes the subtitle off
again when the later lines are others. The limits and what they were measured on are in
[match.ts](../subbot/src/match.ts). Where nothing is found the label offers
AI transcription, which begins with the lines that were heard. When several episodes of one show fit
alike the label names the show, and it goes on listening for the episode; when that stays unknown a
press on the label lists the episodes.

Where the sound names nothing, after 15 seconds or when it is done listening, the label asks about the title
the page has: "Lookup subtitles for Sintel (2010)?". It does so only for a title of exactly that name that has
subtitles, and a press puts the best one on. It trusts a year written in the title, not the one in the page's
data, which is often that of the upload. Where two or three titles fit, by the sound or by the name, it asks
"Which one is it?" and a press lists them. When there is no subtitle in the viewer's language it offers AI
transcription again.

To be there sooner, the model is loaded (never downloaded) and the page's playlist opened as soon as
the popup or the menu on the video is opened, and the sound is let go after a minute without a press.
An MP4 file is opened then too, other files not before the press. While a player still loads, it is heard in parts of
five seconds.

Where the address of the page or of the player's frame has the film's IMDb id, or a show's with the
season and the episode, a file of that title that is as long as the video is put on at once. It goes
on listening: an answer that names the same title is taken however sure it is, and its file, which is
in time, replaces the first one; so does the file of another title that the API is sure of. Where the
lines tell nothing, auto sync puts the first one in time. The sound is fetched 45 seconds ahead,
and the next lines are written down while a lookup is out. Where no voice was heard in the first 90
seconds, five seconds of every twenty are listened to until there is one, and what was left out just
before it is heard after all. Lines the model is not sure of, as it writes of music, are not sent.

The player is never touched to be listened to: no jump, no other speed, no silence. The sound is
read from the file, or from the playlist the page has fetched. For a player that feeds the video
itself, `tap.js` keeps the sound the player hands its MediaSource (32 MB of a film at most, in
the page's memory), and SubBot's worker reads that. There it hears as far ahead as the player has
loaded, and more as it plays, so a film is named once its first lines are loaded, and not at all
when it was started far into it. A page that was open before the extension was installed has to be
loaded again. A protected video cannot be heard. The playlists are noted from the moment the page
opens, as a browser lists only its first 250 files, and those read for the film that is on are
tried first.

While it runs, the popup lists the steps: the model and its download, how far it has listened,
the words so far with the lines it heard and when, and the lookups. On the video the label
says what runs, and once it is known when the first line comes; its menu has how far it is, the
last words and Stop. Closing it stops what runs.

The model is downloaded when the extension is installed (44 MB), and made ready when the menu on
the video is opened, so that listening starts within a second. The pieces of a stream are asked
for by the page, as its player does: the browser then keeps them for both, and none is downloaded
twice where they are the same. Where the picture and the sound come in one and in several
qualities, the smallest is read, which the player may not use. A plain file is loaded a second
time, picture and all, as the sound in it lies in too many small pieces: AI transcription stays
60 seconds ahead of the viewer there, and does not go through the whole film.

"Auto sync" puts the subtitle on screen in time with the sound, with the engine of the CDN
loader: [auto sync](../autosync/README.md) hears where somebody speaks in a few short
stretches, without the speech model. Where only what the player has loaded is there, it takes the
parts of that with the most lines, and more as it plays: the lines are moved as soon as their place
is likely, and it goes on listening until it is sure. A file that cannot be placed surely stays as it
is, and so does one of fewer than 12 lines on a video longer than five minutes.

The first subtitle is put in time first. The second is then timed to the first, whose lines begin
when its own do, whatever the languages are; where that cannot be told it is heard by itself. A green
tick on the button says that both are in time, until one of them is moved or replaced. "Sync" shows
how far the lines were moved, and "Reset" goes back to the times in the file.

"AI transcription" runs SubBot, the same code as the site and the CDN loader, inside the
extension, and writes what is said: it does not look for a file, as the other button does that.
The lines are drawn by the extension, not by the
player, which may turn off a text track it does not know. After an ad in the same player, or when
the film comes again in another quality, it goes on, and what was written before stays. Stopped,
done or failed, its lines stay on the video as a subtitle like any other. When nobody speaks in
the whole film it says so. The model and the
spoken language are in Settings.

Settings also keeps two choices for later, both on: `diagnostics` and `helpTranslate`. Nothing reads
them yet: no diagnostics are sent, and nothing is translated for others.

"AI translation" puts the lines on screen into another language on the device, from a subtitle or from
what AI transcription writes. It starts when a language is picked, and "Stop" brings back the original.
Where there is a subtitle of the film in that language, it asks whether to use that. The engine is
Mozilla's Bergamot, which is in the package (`vendor/`); its models, about 25 MB for a pair with
English, come from Mozilla's public store and are checked against their hash. Between two other languages it goes by way of English. The model for the
viewer's own language is downloaded when the extension is installed, as the speech model is.

It works on a broadcast too, of a player that feeds the video itself: from where the viewer is, for
as long as it goes on. On a computer that is fast enough the lines are written word by word: a sentence
is listened to again about every second while it is said, so a word may still be corrected
in the last row. The rows begin at a fixed left edge, words are only added at the end, and a full row
moves up (`src/roll.ts`). Otherwise whole lines come, a second or so after the words where the player
loads less than six seconds ahead, and stay for as long as it takes to read them. What was heard is let go of, so a long evening takes no more memory than a
short one. No file is known for a broadcast, so "Auto identify video" and "Auto sync" are not
offered there. A video whose address is a live playlist, which the browser plays by itself, cannot
be heard, nor can a call or a camera.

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

## On your own site

Put `data-tsdb-no-overlay` on a video, or on an element around it, and the label with its menu does not
come up there by itself:

```html
<video src="film.mp4" data-tsdb-no-overlay></video>
```

It counts whatever its value, and may be added or taken away while the page is open. The viewer has the
last word: once the extension's button in the browser is pressed, the label is there until the page is loaded again. For
a video in an iframe it goes in the page of that iframe.

## How it works

`tap.js` and `spot.js` are on every page. The first runs in the page's own world: it keeps the
sound a player loads, and tells of a video inside a component, whose events do not leave it. The
second notes the playlists the page fetches, waits until there is a film, and then has
`background.js` inject `content.js` and `ai.js` into that frame. The popup injects them into
every frame of the tab, and calls them through `scripting.executeScript`, always at once: by itself
the browser waits for each frame to have loaded, and one endless ad would hold up everything. Nothing
of a page is sent anywhere before the viewer asks for something, and no website is named in the
code.
The content script lives in the extension's isolated world, so the page cannot see or
call it.

| File                                   | Does                                                                                                                                                |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/popup.ts`                         | the popup: video picker, search and suggestions, seasons and episodes, results, sync, style, settings, AI subtitles                                 |
| `src/titles.ts`                        | suggestions (`/app/search/suggest`), a show's seasons (`/v1/by-imdb`), poster addresses                                                             |
| `src/fit.ts`                           | the match score; pure                                                                                                                               |
| `src/hi.ts`                            | hearing-impaired text out of a line; pure                                                                                                           |
| `src/i18n.ts`                          | `static/locales/<lang>.json`, read by the popup itself so Settings can switch language; `static/_locales` holds only the store name and description |
| `src/content.ts`                       | per frame: lists the videos, guesses the title, draws the overlay                                                                                   |
| `src/overlay.ts`                       | a closed shadow root over the video's rectangle, with the label and its menu; a text track when the video itself is fullscreen                      |
| `src/progress.ts`                      | what "Details" in the menu shows of a run                                                                                                           |
| `src/spot.ts`, `src/film.ts`           | waits until there is a film, and what counts as one                                                                                                 |
| `src/pair.ts`                          | how well the second subtitle meets the first, and the last seconds between them                                                                     |
| `src/glide.ts`                         | moves a title that does not fit, while the mouse is on it                                                                                           |
| `src/lift.ts`                          | the lines dragged to another place, and back                                                                                                        |
| `src/background.ts`                    | puts the bar on that film, looks things up for the search on it, and downloads the model at install                                                 |
| `src/searchbox.ts`                     | the search on the video                                                                                                                             |
| `src/keys.ts`                          | keeps what is typed there from the page                                                                                                             |
| `src/files.ts`                         | the files of a title, and the one that fits best                                                                                                    |
| `src/names.ts`, `src/hint.ts`          | title, season and episode from the player, then page metadata, then the tab title                                                                   |
| `src/ai.ts`                            | SubBot through a core session, as the loader runs it                                                                                                |
| `src/find.ts`                          | names a film by its first lines                                                                                                                     |
| `src/tap.ts`                           | in the page: keeps the sound its player loads                                                                                                       |
| `src/source.ts`                        | where the sound of a video can be read: file, playlist, or what `tap.ts` has                                                                        |
| `src/sound.ts`                         | reads it in stretches, and waits where the player has not loaded more yet                                                                           |
| `src/live.ts`                          | tells a broadcast from a film                                                                                                                       |
| `src/roll.ts`                          | the lines of a broadcast, word by word in rows that do not move sideways; pure                                                                      |
| `src/translated.ts`, `src/mt-lines.ts` | the lines in another language, what is about to be said first                                                                                       |
| `src/mt-files.ts`, `src/mt-worker.ts`  | the translation models and the engine that runs them                                                                                                |
| `src/logo.ts`                          | our logo, drawn for the popup and the menu                                                                                                          |
| `src/streams.ts`                       | the playlists the page has fetched                                                                                                                  |
| `src/stretches.ts`                     | which of the loaded parts auto sync hears next                                                                                                      |
| `src/worker-host.ts`                   | `worker.html`, the hidden frame SubBot's workers run in, in the extension's origin                                                                  |
| `src/carry.ts`                         | the same workers in Firefox, in the background page                                                                                                 |
| `src/near.ts`, `src/guard.ts`          | what the workers may read in the viewer's own network                                                                                               |
| `src/api.ts`                           | client name `chrome-extension` or `firefox-extension`, and a User-Agent naming the extension                                                        |

SubBot's workers run in `worker.html` so their fetches carry the extension's host
access and its model cache is shared by every site. The frame is in the page, so it
starts a worker only for a token the content script sent it through `runtime`
messaging, which page scripts cannot reach. Such a worker reads nothing in the viewer's own
network or computer, whatever a page or a playlist names there, unless the page itself is
there or its player already reads from there and the server lets the page do so. That is asked
once per server (scheme, host and port), not per path. Against a page whose service worker
forges the answer it holds in Chrome only. The check is by name: a public name for a private
address passes. A page sent with
`Cross-Origin-Embedder-Policy` lets the frame start a worker only when the extension's own
files carry that header too, which `cross_origin_embedder_policy` in the Chrome manifest
gives them.

In Firefox the workers run in the background page instead (`src/carry.ts`). A frame of an
extension is part of the page it is in there: it does not hear the extension's messages, cannot
decode sound on a page without https, and stays out where the page's headers say so. The page
cannot reach the background page, so no token is needed.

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
npm run e2e:firefox       # the same in the Firefox that is installed, the Firefox build
npm run icons             # static/icons from scripts/icons.mjs
```

`e2e:firefox` takes `FIREFOX_BIN`; `e2e/firefox.ts` says how the extension gets in. CI runs
all of it in `.github/workflows/extension.yml`, only when the extension, `packages/core/src`,
`packages/autosync/src` or `packages/subbot` changes.
