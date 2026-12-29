# SubtitleDB for Jellyfin and Emby

Two subtitle providers built on one shared library.

```
src/SubtitleDb.Core       the API client and the ranking, netstandard2.0
src/SubtitleDb.Jellyfin   the provider for Jellyfin 10.10 and later, net8.0
src/SubtitleDb.Emby       the provider for Emby 4.8 and later, netstandard2.0
```

## Install

Jellyfin: in Dashboard > Plugins > Repositories, add
`https://cdn.thesubtitledb.org/plugins/jellyfin/manifest.json`, install TSDb from
the catalog and restart. Updates come through the same repository.

Emby: unzip [subtitledb-emby.zip](https://cdn.thesubtitledb.org/plugins/emby/subtitledb-emby.zip)
into Emby's `plugins` directory and restart.

Then tick TSDb (Jellyfin) or SubtitleDB (Emby) and pick the download languages in each library's settings:

- Jellyfin: Dashboard > Libraries > Manage library > Subtitle Downloads
- Emby: Settings > Library, edit the library with "Show advanced settings" on

## Settings

On the plugin's page, under Dashboard > Plugins in Jellyfin or Settings > Plugins in
Emby:

| Setting                                              | Default                         |
| ---------------------------------------------------- | ------------------------------- |
| Get latest subtitles on play                         | on                              |
| Sync subtitles with other subtitle tracks (Jellyfin) | off                             |
| Sync subtitles with audio (uses CPU/GPU) (Jellyfin)  | off                             |
| Subtitles per language, 100 to 2000                  | 500                             |
| API address                                          | `https://api.thesubtitledb.org` |

With another address set, subtitles are downloaded from that host only, so a mirror has to
serve the files itself.

[src/SubtitleDb.Jellyfin](src/SubtitleDb.Jellyfin/README.md) says what each Jellyfin
setting does.

## SYNCED track (Jellyfin)

With either sync setting on, every TSDb download also writes
`<video>.SYNCED - TSDb.<lang>.<ext>` where Jellyfin saves subtitles, with `(syncing) ` at
the start of every cue, and refreshes the video so it is listed. One job at a time then
lines it up with Jellyfin's own ffmpeg:

- Other subtitle tracks: against a text subtitle inside the video (not forced, the same
  language first), in twelve pieces of 30 seconds spread over the film. ffprobe reads those
  pieces and nothing between them. A track titled "Forced" counts as forced, and one with no
  line in more than four of the twelve is left for the next.
- Audio: against the speech in 16 pieces of 10 seconds of the default audio track, found with
  Silero VAD v5 run in C# (no ONNX Runtime). From 5 channels up only the centre channel is
  read, unless there is nothing in it.

Where a scene was cut there may be more, so it looks at 40 pieces then. It also takes more when
the first ones do not settle it: up to 40 of a track and 80 of the audio, and 30 for the places
of the cuts.

How the file is found its place is the browser's [auto sync](../../packages/autosync/README.md)
in C#, held to the same answers by `plugins/shared/sync-cases.json`: a shift of up to five
minutes, another speed (framerate), and scenes that were cut or added. Each part of the
film gets its own shift, and lines of a scene that the video does not have are taken out.

From 98% sure the file is rewritten with the new times and without the mark, or as it came
when it was on time. Otherwise, or after 15 minutes, it is deleted. Each outcome is one
Information line in Jellyfin's log, with the reason. A file already synced is not done
again when the same subtitle is downloaded again. Nothing is sent anywhere: it all runs in
Jellyfin.

Tested on 515 files for 20 films and episodes. Right means 9 lines in 10 are within half a
second:

| The file                  | Right before | Against a track | Against the audio |
| ------------------------- | ------------ | --------------- | ----------------- |
| as found                  | 93%          | 98%             | 97%               |
| seconds or minutes off    | 0%           | 98%             | 99%               |
| at another speed          | 0%           | 100%            | 100%              |
| with a scene cut or added | 0%           | 97%             | 96%               |

Nearly all of the others were deleted. Kept with a part still in the wrong place were 1
against a track and 2 against the audio. Of 98 files for another film none was kept.

A film of 100 minutes on a local disk takes 1 second against a track and 6 against the audio
on one processor core. With three cuts it is 5 and 14, and 17 when nobody speaks in it. It
needs up to 150 MB of memory, and ffmpeg another 26.

Jellyfin lists the result as "SYNCED - TSDb - English - SUBRIP - External".

## Search

The host's subtitle search asks for one language at a time. The plugin looks the video
up by the first of these that finds it:

- the IMDb id
- the TMDB id, for a film
- the series' IMDb id, with the season and episode
- the series name, season and episode, with the episode title to choose between episodes

A subtitle recorded against the playing file's release ranks first. A file named only
for its title, year or episode, such as `The Matrix (1999).mkv`, names no release, so
nothing is matched to it by release name. Subtitles filed
under another episode, or in a format the host cannot show, are left out, and so is one
with under a quarter of the usual line count for its language, which covers only the
foreign dialogue. Each result
shows the release name (or the line count when there is none) and its language, and a
same-release subtitle is marked as matching your file. The result's comment says why it
ranked where it did. The file reaches the host in UTF-8, typed by its stored format.

## On play

When a film or an episode starts, the plugin saves the best match beside it, also when
it has subtitles already. The library's subtitle settings decide what it asks for:

- The download languages are tried in order, and the first with a match is saved.
  Nothing is asked when none are set.
- "Only download subtitles that are a perfect match" (Emby: "Require a hash match"),
  on by default, saves only a subtitle recorded against that release.
- "Skip if the default audio track matches the download language" skips a language the
  default audio track (or the first one) is already in.
- With SubtitleDB unticked for the library, nothing is asked.

Each video is asked for at most once in 10 minutes, and a subtitle already beside it is
not saved again.

Jellyfin: the lookup runs when the player asks for the video's tracks (PlaybackInfo),
before Jellyfin answers, and the player waits up to 4 seconds for it. A subtitle found
in time is in the list the player starts with, and so is its SYNCED copy, which is
rewritten in place once synced. A player picks tracks by number, and Jellyfin numbers
files beside a video before the tracks inside it, so while a video plays the plugin adds
and removes no file: one found late, or a SYNCED copy that could not be synced and is
removed, waits until the video stops. Emby: players read the subtitle list as playback
starts, so a new subtitle is listed from the next play.

## When the API fails

Each request waits up to 15 seconds. A timeout, a failed connection or a server error is
retried twice. After that the search lists nothing from SubtitleDB and the host logs one
warning. A download that is empty or a web page is refused.

## Build

```bash
python3 tools/build-plugins.py                    # both; --host jellyfin or --host emby for one
python3 tools/build-plugins.py --repo <url>       # also dist/repo/, a Jellyfin repository
```

Needs the .NET 8 SDK.

| Output                                   | Use                                                                     |
| ---------------------------------------- | ----------------------------------------------------------------------- |
| `dist/jellyfin/TSDb_<version>/`          | copy into Jellyfin's `plugins` directory                                |
| `dist/subtitledb-jellyfin-<version>.zip` | the same files, zipped                                                  |
| `dist/emby/SubtitleDb.Emby.dll`          | copy into Emby's `plugins` directory                                    |
| `dist/subtitledb-emby-<version>.zip`     | the same file, zipped                                                   |
| `dist/repo/`                             | with `--repo`: the zip and a `manifest.json` naming it at `<url>/<zip>` |

`--history <manifest>` keeps every version an earlier manifest lists. No host assembly
ships, since a bundled copy would shadow the server's own. Emby resolves a plugin's
references only against its own assemblies, so its build is one DLL with Core compiled
in, and the build fails if a second DLL appears in `dist/emby`.

## Tests

```bash
dotnet test SubtitleDb.sln
python3 -m pytest              # the packaging rules, no compiler needed
```

`tests/SubtitleDb.Tests` runs the shared cases in `plugins/shared`: which subtitle is the
right one, and where a file belongs on a film. The Jellyfin and Emby test projects check
each host's translation and are separate because one process cannot load both hosts'
assemblies. [plugins/hosts](../hosts/README.md) tests the plugins inside the real servers.

## License

MIT, in [plugins/LICENSE](../LICENSE), which ships in the Jellyfin folder. Emby's
plugins share one directory, so there the assemblies carry the copyright instead.
