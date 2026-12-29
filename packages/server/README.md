# @subtitledb/server

Subtitles on your own server.

- `sync` puts a subtitle file in time with its film.
- `identify` tells which film or episode a video is, from what is said in it.
- `transcribe` writes a subtitle file from the sound.

Needs Node 22 or newer, and [ffmpeg](https://ffmpeg.org). Runs on the processor. The sound
never leaves your server: `identify` sends the first lines it heard to SubtitleDB as text.

```sh
npm install @subtitledb/server
```

Guide: https://api.thesubtitledb.org/docs/server-sdk

## Auto sync

```js
import { writeFile } from 'node:fs/promises';
import { sync } from '@subtitledb/server';

const { status, text, encoding } = await sync('film.mkv', 'film.srt');
if (status === 'moved') await writeFile('film.synced.srt', text, encoding);
```

`status` is `moved`, `on-time`, `unsure`, `other-film` or `failed`. SRT, VTT, ASS and SSA files
keep everything but their times. It takes no model.

## Identify

```js
import { identify } from '@subtitledb/server';

const { status, imdbId, title, season, episode } = await identify('video.mkv', { model: 'base' });
```

`status` is `found`, `unknown` or `failed`. A film nobody has a subtitle for is not known, and
one that begins with a song may not be.

## AI transcription

```js
import { writeFile } from 'node:fs/promises';
import { transcribe } from '@subtitledb/server';

const { status, text } = await transcribe('film.mkv', { model: 'small' });
if (status === 'done') await writeFile('film.srt', text);
```

`status` is `done`, `silent` or `failed`.

## Models

| Name       | Model                                                                                    | Languages | Size   |
| ---------- | ---------------------------------------------------------------------------------------- | --------- | ------ |
| `tiny`     | [Whisper tiny](https://huggingface.co/ggerganov/whisper.cpp)                             | 99        | 44 MB  |
| `base`     | [Whisper base](https://huggingface.co/ggerganov/whisper.cpp)                             | 99        | 82 MB  |
| `small`    | [Whisper small](https://huggingface.co/ggerganov/whisper.cpp)                            | 99        | 264 MB |
| `parakeet` | [NVIDIA Parakeet 110M](https://huggingface.co/handy-computer/parakeet-tdt_ctc-110m-gguf) | English   | 90 MB  |

A model is downloaded from Hugging Face the first time it is used, checked, and kept in
`~/.cache/subtitledb` (`%LOCALAPPDATA%\subtitledb` on Windows), or in the folder that `models` or
`SUBTITLEDB_MODELS` names. A file that is in that folder already is used as it is.

## Command line

```sh
npx @subtitledb/server sync film.mkv film.srt -o film.synced.srt
npx @subtitledb/server identify video.mkv --model base
npx @subtitledb/server transcribe film.mkv --model small -o film.srt
```

It ends with 0 when it worked, 1 when it did not, and 2 when it was called wrongly. Without `-o` the
subtitle is printed.

## Options

| Option       | For                      |                                                                                         |
| ------------ | ------------------------ | --------------------------------------------------------------------------------------- |
| `language`   | all                      | The language that is spoken, `en` say. Picks the soundtrack, and is heard if not given. |
| `model`      | `identify`, `transcribe` | `base` if not given.                                                                    |
| `models`     | `identify`, `transcribe` | The folder models are kept in.                                                          |
| `workers`    | `identify`, `transcribe` | Cores to use. Half of them, and four at most, if not given.                             |
| `onDownload` | `identify`, `transcribe` | Called with bytes while a model comes in.                                               |
| `key`        | `identify`               | Your SubtitleDB API key, or `SUBTITLEDB_KEY`. Works without one.                        |
| `format`     | `transcribe`             | `srt` or `vtt`.                                                                         |
| `onProgress` | `transcribe`             | Called with seconds of the film.                                                        |
| `signal`     | all                      | An `AbortSignal`. It is the one thing that makes a function throw.                      |

`FFMPEG_PATH` and `FFPROBE_PATH` name programs that are not in the path.

## Films at an address

A film can be an `https://` address too. A playlist or a redirect there can make ffmpeg ask other
hosts. If you take addresses from people you do not know, run this where the network reaches public
hosts only, and nothing of your own.

## Licences

MIT. Contains [whisper.cpp](https://github.com/ggml-org/whisper.cpp) (MIT) and the voice detector
of [Silero VAD](https://github.com/snakers4/silero-vad) (MIT). Whisper models are MIT. Parakeet is
CC BY 4.0, by NVIDIA.
