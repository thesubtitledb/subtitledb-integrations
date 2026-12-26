# @subtitledb/autosync

Puts a subtitle file in time with the film on the page: a file that starts seconds early or
late, runs at another speed, or slips where a scene was cut. The options, the result, how
often it is right and what it costs are in
[docs/documentation.md](../../docs/documentation.md#auto-sync).

Two calls:

- `runSync(req, deps)` is the `Syncer` contract from `@subtitledb/core`, for a file a session
  loaded. The CDN loader wires it; a page bundling its own engine passes it to `createSession`
  as `syncer`.
- `syncFile(req, deps)` is behind `SubtitleDB.sync`, for a file of the page's own.

`deps` says where SubBot's worker and engine are.

## How it works

A line at `t` of the file belongs at `rate * t + shift` on the film. The search looks for one
rate and one shift, or for several shifts where scenes were cut or added.

**Hearing** (`src/ears.ts`). [SubBot's](../subbot/README.md) two workers do it: one reads a
stretch of the sound from where the player gets the film, the other runs the voice detector
over it. No speech model is loaded and nothing is transcribed. When the host refuses the
worker, the page asks for the sound the way the player does.

A stretch is about ten seconds. It is made of whole segments, or of whole clusters in MKV and
WebM: cutting it out exactly fetches 17 s of the film where segments are 6 s long, and any ten
seconds about there do as well. What was heard is kept as long as the element plays the same
film, and so are the lines of a file that was put in time: the next file is compared with
those. Files that are compared at the same time share the two workers and what they hear.

**Lines** (`src/file.ts`). Noises, songs and signs are left out when enough is spoken. One
line is on at a time: typeset files draw a sign or a song as hundreds of cues, so what starts
within a second of the cue before is the same line, and a line ends where the next begins.

**Comparing** (`src/align.ts`). For each stretch, every shift up to five minutes either way
and seven speeds, it works out how much likelier the speech heard there is if the file belongs
at that shift. Three signs count: speech while a line is on, speech that starts where a line
starts after a pause, and a pause that starts where a line ends. The stretches are then read
as one chain in which the shift lasts, or changes with a small chance. What comes out is a
probability for each answer, and one for "no shift fits", which is what a file of another film
gets. One stretch is right less than half of the time by itself, so nothing is done before
several agree. A file of few lines has none in the stretch at most shifts. That tells nothing
about those, and the shifts that have one are compared with each other, or signs and songs
would fit any film.

**Where to listen** (`src/plan.ts`, `src/search.ts`). First near both ends of the film, at
lines that start after a pause, since those tell most. When both ends have the same shift
there is no wrong speed and most likely no cut. Then one stretch at a time, each chosen after
what the last one said:

1. until the answer is 97% sure. The lines are moved then, for the viewer who is waiting.
2. until three stretches agree.
3. close to a cut, when the shift is not the same everywhere, until less than half a minute is
   left between two stretches that disagree. The cut is put in the middle of that.

After 20 stretches it is moved when that is 95% sure, and otherwise left alone. Working it
out takes the page 10 to 60 ms in all on a desktop computer, in pieces of 2 to 10 ms.

**Two files** (`src/beside.ts`). A reference, or a file that was moved before, is compared the
same way, with its lines in place of the speech. That needs no sound, so all of the film can
be looked at, in pieces of 30 s. They are longer for a file of few lines, for four of them to
fit in, and a short video has at least six. First come five from one end to the other, which
tell the speed, then the ones half way between, until 65 were compared or there are no more: a
part of the file that is off by itself is seen that way. Once it is sure, only a cut is looked
at more closely. Of two files the one with less than half as many lines is looked for in the
other, whichever is on time. The [browser extension](../extension/README.md) has only this
part, as `@subtitledb/autosync/beside`, to show two subtitles at once.

## What it cannot do

- Two cuts close together, or a cut in talk without pauses. Of 99 files with a cut 13 were not
  right afterwards: 7 were left as they came, 6 are right for a part of the film.
- The exact place of a cut. Of a thousand lines about 5 beside it are off, or taken out though
  somebody says them, and 20 or more in one file out of five.
- A film with little speech, or a file that says little of what is spoken, ends as `unsure`.
  Of files with 6 to 35 lines that were off, one in four was moved to its place.
- A file at 1.001 times the speed (23.976 against 24) on a short episode: the ends differ by
  about a second, which is little to go by.
- A live stream has no end to compare with, and answers `failed`.
- A film under DRM cannot be read, nor can sound in a format SubBot does not read.

## In C#

The Jellyfin plugin has `align.ts`, `plan.ts` and `search.ts` in
[C#](../../plugins/dotnet/README.md#synced-track-jellyfin), for a server that syncs without a
page. A change to them goes into both: `plugins/shared/sync-cases.json` has the answers that
the tests of both have to get. It has no `beside.ts`: for all of a track inside a video it
would have to read the whole video, so it searches a track in stretches, as it does the sound.

## How it was measured

Speech was found in the whole sound of 75 films and episodes in 10 languages, with their
subtitle files of known timing: as found, moved by up to 112 s, at six other speeds, and with
a scene of 4 to 94 s cut or added. The numbers in `WEIGHTS` and `LIMITS` come from 55 of them.
The other 20 were kept for the table in the docs, which is for exact stretches; with whole
segments of 2 to 10 s the share of right files is within about a point of it. The sound and
the files are not in this repository; `test/film.ts` makes up a film for the tests.

Tried and left out: stretches of 15 s, which find more only because they add up to more
sound; a prior for short scenes; looking for the lines that fit a cut best, which lost as many
lines as it saved; and words heard by SubBot's small model, which could help
only the files that end as `unsure`, about 3 in 100, for another 43 MB.
