# @subtitledb/subbot

On-device subtitles for a video that has none. Reads the audio the player is already
playing, transcribes it in the browser with whisper.cpp, shows the first line within
seconds of the click, transcribes the whole file behind the viewer and hands it over
as a complete WebVTT.

The public surface is `runTranscription(req, deps)`, the `Transcriber` contract from
`@subtitledb/core`. The CDN loader wires it; a page bundling its own engine passes it
to `createSession` as `transcriber`. The options are documented with the rest of
`transcribe` in [docs/documentation.md](../../docs/documentation.md#transcription).

## How it runs

Three kinds of worker, one script (`src/asr/worker.ts`), the role decided by the first
message.

The audio worker opens the source and answers windows of 16 kHz mono PCM. It demuxes
MP4 (flat and fragmented), Matroska and WebM, MPEG-TS, HLS and DASH itself, reads the
least it can (a flat MP4 with its index in front opens with one request, or two when the
index is over 256 KB, as a film's is; a window of it is a few more, six at a time), and
decodes with the browser's `AudioDecoder`, four seconds at a time, so that a window a
viewer waits for is not behind a long one. A window that goes on from one before it decodes
the new part alone. A server without Range support sends the whole file, which is read
while it arrives. HLS and DASH segments are read as fragmented MP4, MPEG-TS or bare
AAC; WebM segments are not. Their audio is kept until every tier has covered it.

Two channels are averaged. Of five and more it is five sixths the centre, where a film has its
talk, and a twelfth each left and right (`downmix` in `src/audio/resample.ts`). In the 5.1
sound of three films, 791 words, the small model gets 29% of them wrong that way and the base
model 22%, against 44% and 37% with the average of all six. Browsers may differ in the order of
the channels, so `src/audio/decode.ts` asks: it decodes a frame that has sound in the centre
alone.

The model gets a window at full volume, its loudest sample at one. At the volume most films
have, that changes nothing. Of nine films made 20 dB quieter the small model gets 14.9% of the
words wrong with it and 16.5% without, the base model 9.8% and 10.8%. The voice detector gets
the sound as it is.

The parts of a stream each have a clock. A DASH period says how far it is from the film's.
An HLS playlist does not, so a part (all of it, or what follows a discontinuity) starts
where its first segment is put, as players have it: with the sound or the picture,
whichever is first, so a film whose sound starts late has it late here too. A part in
another format, an advert say, gets a decoder of its own, and is a silence when the
browser has none for it.

`src/players.ts` finds the stream. The object handed in may be the library that plays it, or
a player with one inside: `LIBRARY` there lists where players keep theirs, and it has to
drive this very element. Else `ADDRESS` lists where players tell the address they were given.
So a new player is a line in one of the two lists.

The soundtrack is the one the player says is on, found in the stream by its name or its
language (`src/audio/soundtrack.ts`). The player is asked again every second. When it is
another one the run starts over with it; when the run is over, whoever has its file is told
(`again` in the request) and loads it again if it is on.

When the host refuses the worker, the film or later a part of it, another one is started
with `ask` and takes its place: it posts each request to the page, and `src/players.ts`
makes it as the player would. The worker sends no
`Referer` because it is made from a blob, which has none; the page's requests do. hls.js
hands its segments to its own worker and keeps no init segment for MPEG-TS, so listening in
on what a player loads would give the audio from there on at best. Asking gives all of it.

The live ASR worker runs the small model from the playhead, as far ahead as it gets.
It is given the one phrase being said there first, which sets the time to the first
cue, and then longer windows, up to fifteen seconds, as the lead leaves time for them:
the model reads better with more to go on.

It is started before the click. When the session offers the transcription row it
calls the engine's `warm`, and `src/warm.ts` spawns the live worker then: the engine
is compiled, and the model loaded into it when a past run left it in the Cache API. A
model that is not there is not downloaded, that waits for the select. The run that follows
takes the worker over, so the click pays for the first window alone. One warm worker per
page, dropped after five minutes without a select, and none started while a run is on.

A model that is not on the device yet comes in parts, in the order the first window needs
them (`orderOf` in `src/asr/asr-role.ts`): the half that listens, which is given the window
while the rest comes in, then the one that writes and the commonest words. English is
written with those, and such a window once more when the rarer words are in. Those, storing
the file and listening to the next window all wait until the first line is written.
`LAYOUTS` in `src/asr/models.ts` says where in a file each part is; a model that is not in
there, or a host without Range support, is read whole. The parts are asked for four pieces
at a time (`src/asr/fetch-cached.ts`), and where the host sends a request on to another
address, as HuggingFace does, the later ones go there straight away.

The quality pool, up to three workers with the bigger model beside the live one, re-does every window in fifteen second
pieces, nearest the playhead first and then from the start of the file. Its cues replace the live
ones, and where it hears nobody they go; of a line that one of its windows cuts in two the rest
stays, for the next window may be left out. The pool, its download included, starts once the live
tier is thirty seconds ahead, so it never competes with it for the network or the cores, and once
that has found out the language: English has a bigger model of its own. The first of its workers
downloads the model and the others take it from the Cache API; where nothing can be kept there is
only the first. When the English model cannot be had, or fails for good, the one for all languages
takes over, and when that one fails the live tier does the whole file. The run is over once both
have covered it: what the bigger model got lost in is left to the live tier. That does it as soon as
the viewer has half a minute of lead, where it lies further on or was given up by the English model,
and the rest at the end.

Once the first worker of the pool is ready the live one is stopped, and one more with the bigger
model takes its place: as many are at work as before, and no longer two on the same words. With
under five cores that one is the whole pool. From then on the pool does what the viewer waits for
too, the phrase at the playhead first after a seek. The small model comes back for another
soundtrack, when the bigger one fails or makes way for another, and at the end for what that one got
lost in. It also comes in beside the English one once that has been lost for more
than a window, as a viewer may be near, unless the next half minute and all that the English one has
been over further on have their lines already. It leaves when that is sure again and nothing ahead
of the viewer is left to it, and stays where it would have to be downloaded again. If it cannot be
had any more the bigger one goes on alone, and what that gets lost in is left out. The small one
does the whole file alone with under 4 GB of memory, on a touch screen that does not say how much
there is (Safari gives every iPhone four cores), where a window cannot be interrupted, and where the
bigger one would take over 0.3 s for a second of sound (`takesTurns` and `ALONE_MS` in
`src/schedule.ts`, `MODEL_MS` in `src/asr/models.ts`). With five cores or more it stays at work
beside the pool in the last three of these, and also where it would have to be downloaded again, and
in a broadcast, which it writes while it is said. The speed goes by the windows of either model
while it is at work alone, and is not asked again of a device that was quick enough when the models
changed.

The scheduler (`src/schedule.ts`) is a set of intervals per tier and two functions:
`nextWindow` answers the next stretch to read, `phrase` where to cut it. The voice
detector hears a window before the model does. Silence is never transcribed, a window
starts at the first word and ends in a pause of its second half, and the next one starts
where it was cut. Only talk without such a pause is cut elsewhere, where it is quietest.

A window picked before a seek, or before the model was in, is picked again from where the
viewer is. A seek also gives up a window that is not what comes next any more. Where the
browser cannot interrupt one, a live window that is far away is dropped, unless it is done
in a second or so, by stopping that worker and starting another. While the seek bar is
dragged nothing new is read until it rests.

While a window is written the one after it is read, and listened to where windows can be
interrupted, so the model has the next one at once.

A read or a window that fails is tried again, for three minutes in all: a connection drops
and comes back, and the lines so far stay on screen. Seven seconds when nothing has been
read yet, or when it is a bigger model that fails and not the sound. A seek tries at once, and
does not count as one of the tries.

A connection can also stay open and bring nothing, which a browser may wait for without end. What
the workers ask for (the models, the engine, the voice detector and the sound) is given up after 30
seconds without a byte, or 60 without a first one (120 where those have been slow to come), and
asked for again (`src/silence.ts`): a model from where it was, up to seven times in a row without a
byte more, and once at a host that was never heard of. A request can be waiting for its turn behind
those made before it, so what they bring counts for it as well: a slow line is not a silent one. If
the small model never comes the page gets the error `model_download`.

A window is decoded in one pass, whole, and cut into lines where the model wrote a
timestamp. It is given two seconds of silence after its last word (`ROOM` in
`src/asr/models.ts`): cut off right after it, Whisper goes on making words up. A line it
was not sure of is dropped, by Whisper's own mark for a failed decode (`SURE` in
`src/cues.ts`), and a line too long for the screen is cut after a sentence or in a pause.
A decoder that goes round in circles is stopped at more characters than anyone says in the
time. One that runs out of room, as Whisper's 224 tokens are for fast talk in Bengali or
Burmese, says where, and the next window starts there. A window with speech in it and no
line to show for it is heard again in two halves. Not by the English model once it has been lost
for more than a window: it is another language then, or a song, in the halves as well, and the
window that this ends in is left to the small one.

The English model writes when each word begins and ends, and no lines: a new one starts
after a pause of a second, and too long ones are cut as Whisper's are. It writes numbers in
words, so an English line has those from eleven on put in digits, as subtitles do
(`src/numbers.ts`). A window it is less than 70% sure of, taken over all its tokens, is left
to the live tier, and so is one where that has heard another language. That is how it tells
other languages: 70 of 72 windows of a German and a Spanish film are such, and 13 of 231 of
seven English ones. When they outweigh the others by 45 seconds (`DOUBT` in `src/subbot.ts`)
the film goes on in another language, or is sung. The model for all languages takes over then.
It does all of that stretch again, and the last windows before, as the English one is sure of a part
of it, and wrong. The small one goes over it first, and the next one is told what was heard there:
either of them may miss another language where some English is said in between. The English model
comes back where two minutes more are in English than in other languages (`GOES_ON`), as after a
long scene. If it gets lost again before it has been sure of two minutes, the film stays with the
other. Where nothing can be kept it does not come back, as it would be downloaded again. No other
model is fetched with less than five minutes to go, or less than half of a short film (`WORTH`): a
song under the credits is left to the live tier. With under five cores the model for all languages
may be too slow to do it alone, and the small one would have to, to the end. The English one is
given up after two minutes there.

A film may change its language. The first step of Whisper's decoder has the odds of every
language in it, so each window comes back with the one it sounds like most, and how many times
likelier that is than the one it was told to write. Until two windows with lines agree on a
language each is written in its own. From then on a window is told the language of two of the
three nearest to it. Those next to each other that sound like the same other one are written
again in it when together that is 500 times likelier (`OTHER` in `src/subbot.ts`). Whisper hears
a language in music too, but is not that sure of it: in 18 films in one language this happens
once in 2669 windows. One window of clear English is enough, and Spanish takes two or three, as
Whisper takes it to be only 30 to 50 times likelier than English. A language that the film is
known to have takes only 20 times: two windows are in it already, or those that sound like it, 20
times or more each, are a million times likelier over the whole film. All of those are written
again then, so an exchange here and there that fills most of a window is heard too, if not the first
time. A window with less than three seconds of speech counts for less, by how much is said in it, so
a word in the old language does not hide a scene in the new one. One with two languages in it is
written in one of them. Languages that Whisper mixes up stay mixed up: a film in Urdu may be partly
in Hindi.

A few words tell little of a language: English in a hall came back as Welsh, Thai and Malay. So until
one is known a window that sounds like another than English is written in English too, and that is
kept unless the other is 10 times likelier (`FOREIGN` in `src/window.ts`), or 500 times for a
language that few films are in. Once a window was clearly in one, the next need not be, and once
English was clearly heard another takes 500 times, or its neighbours, as later in a film. Of 74
windows that were in another language 71 were 13 times likelier to be in it or more.

Cues go to the element's own `TextTrack`, the one the html5 adapter's `<track>`
already stands for, so the browser renders them. A player that owns captions and
turns the native track off gets an overlay. When every second is covered the run
resolves with the file and the adapter sets it as the track's source.

When the session passes `identify` (it does unless `identify: false`, and never while
translating), the cues heard so far are sent to the corpus at 30, 60 and 120 words,
one lookup at a time. A match is shown only once the words heard from 30 s past the
first line sent agree with it (`VERIFY_*` in `subbot.ts`); one that does not is dropped
and its episode never taken again. Then the run stops every worker, replaces the track's cues
with the file the session fetched (already shifted, and in the viewer's language when
the corpus had one to line up), and resolves with that file. A run that covers a short
file while a lookup is out waits for the answer before it resolves.

[Auto sync](../autosync/README.md) listens with the same two workers, through
`src/listen.ts`. Its live worker loads the voice detector and no speech model. Its audio
worker reads `whole` segments or clusters, since any stretch about there does, and opens a
source for `parts` of it only: a server without Range support is an error there, and not a
download of the film.

## Models

| quality    | live              | behind              | behind, for English |
| ---------- | ----------------- | ------------------- | ------------------- |
| `fast`     | tiny-q8_0 (43 MB) | none                | none                |
| `balanced` | tiny-q8_0         | base-q8_0 (82 MB)   | Parakeet (90 MB)    |
| `best`     | base-q8_0         | small-q8_0 (264 MB) | Parakeet            |

Whisper's are q8_0 on purpose: on single-thread WebAssembly it is the fastest quantisation
measured (a second of talk takes tiny 0.05 s and base 0.1 s on one core of a PC without
AVX, and a quarter of that on a new one) and within a point of f16 on accuracy.

Parakeet is [Parakeet TDT-CTC 110M](https://huggingface.co/nvidia/parakeet-tdt_ctc-110m) by
NVIDIA, in the [smaller file](https://huggingface.co/handy-computer/parakeet-tdt_ctc-110m-gguf)
that Handy Computer made of it. Both are licensed under
[CC-BY-4.0](https://creativecommons.org/licenses/by/4.0/). It knows English alone. Seven
films done whole in Chrome have 7.5% of their words wrong with it and 8.9% with base, in
0.7 of the time, and the tab takes 160 MB less at its peak. Lines begin as near to a
person's with either, three in four within half a second. A second of talk takes it 0.6 of
what it takes base, and a sixth of what it takes small, which is no better in English.

With one model at a time, on four cores, the same films have 7.4% of their words wrong and
take 1.3 times as long as with tiny alone, which has 12.5% wrong. A German and a Spanish film
have 12.2% wrong with base and 20.8% with tiny alone, and take twice as long.

With five cores the bigger model in the place of the small one takes the seven films from 216 to 127
seconds, and the other two from 81 to 46, with two fifths and a third less processor time, the same
words and no more memory.

By default the models come from HuggingFace and are kept in the Cache API. `models` points at
a directory of your own with the same files in it; without Parakeet's there, base does English.

## The WebAssembly build

`wasm/build.sh` builds `wasm/dist` from a pinned whisper.cpp with Emscripten 7.0.5: single
thread (no SharedArrayBuffer, so it runs on any page), SIMD, no filesystem, embind. There
are three engines, which differ in how they multiply, and `src/asr/engine.ts` picks one:
`subbot-relaxed.wasm` where relaxed SIMD's byte dot product comes out right,
`subbot-bytes.wasm` on ARM without it, `subbot.wasm` everywhere else. `wasm/subbot.cpp` is
the binding: load a model, whole or in parts, load the voice detector, transcribe a float
buffer with the options that matter here (trimmed encoder context, greedy, no fallbacks, a
limit on what is written). The model is read straight off the JavaScript array, so a cached
one is in memory in a tenth of a second, and the file is let go of once it is stored. The
engine's memory is 133 MB with tiny or Parakeet in it and 235 MB with base. The built files
are committed because CI has no Emscripten.

A window rests every 10 ms where the browser has JavaScript Promise Integration (Chrome
137, Firefox 153, Safari 27; `wasm/rest.js`). The worker sees to its messages then: a model
goes on coming in, the next window is listened to, and one the viewer has gone away from is
given up.

`wasm/whisper.patch` goes on whisper.cpp at build time; `build.sh` lists what it does.
Most of it is work a short window does not need: thirty seconds encoded to detect a
language, the same window encoded twice, positions padded to the next 256, logits for
tokens nobody samples.

`wasm/multiply.h` holds the matrix products and the attention in whole numbers, and
`wasm/kernels.c` what Whisper calls of them and its convolutions: nine tenths of a window.
ggml's WebAssembly code takes one row by one column at a time; here the weights are laid out
once, as the model is read, for eight rows by four columns. `wasm/parakeet.c` is Parakeet
written out on the same products, with nothing else in between. `wasm/vad.c` is the voice
detector, Silero's network (6.2, MIT) written out; `wasm/silero.mjs` makes its weights,
`subbot-vad.bin`, from the file in whisper.cpp. `kernels.test.c` and `parakeet.test.c` check
all of them against the same sums worked out one element at a time, and `build.sh` runs both
with every build before it links.

## Tests

`npm test` runs the demuxers against the fixtures in `test/media` (Sintel, twenty seconds,
in every container), the scheduler, the cue rules, the worker client and the orchestrator
against fake workers. `tears-51.webm` there is ten seconds of the 5.1 sound of Tears of
Steel ((CC) Blender Foundation, mango.blender.org). `dub` is the first minute of Sintel
with a second soundtrack, a minute of NASA's "Frank Rubio Tour of ISS in Spanish".
`e2e/subbot.spec.ts` selects the row on a real element, with the real worker, build and
model, under a plain `<video>`, hls.js, dash.js, Shaka and Video.js, and measures the time
to the first cue. The first three players are run again on a host that answers them alone,
and hls.js on the film with two soundtracks, changed before, during and after the run.
