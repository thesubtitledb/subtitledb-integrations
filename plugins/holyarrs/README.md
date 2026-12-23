# SubtitleDB for HolyArrs

A [HolyArrs](https://github.com/HolyArrs/HolyArrs) plugin that adds SubtitleDB as a
subtitle site. Needs HolyArrs 1.3.11 or newer, no account and no key.

## Install

1. Install SubtitleDB from the Plugins page and approve it. It asks only to reach
   `api.thesubtitledb.org` and `files.thesubtitledb.org`, and for the "subtitle site"
   permission.
2. In Settings, Subtitles, add a subtitle site of kind **Plugin** with the address
   `plugin://subtitledb`.
3. Turn on **Machine-made** for that site. HolyArrs counts every offer from a plugin
   site as machine-made and leaves them all out while the switch is off.

HolyArrs scores a plugin site's subtitles at 45 at most and uses them only when no
subtitle from one of its own sites passes, so SubtitleDB fills the gaps the other
sites leave. **Choose a subtitle** lists every SubtitleDB file it offers.

HolyArrs has all plugin sites together make at most three subtitles at once in automatic
searches, a limit meant for plugins that transcribe. The rest of a large search waits for
a later one, six hours on, so a big library fills in over several searches. A file picked
under **Choose a subtitle** is never held back.

## What it does

For each search HolyArrs sends the title, year, season, episode, TMDB and IMDb ids,
release name and wanted languages. The plugin asks SubtitleDB by TMDB id, then IMDb
id, then the title, the same order as the other plugins, and answers with up to five
files per language (20 in all), ranked by the shared rules in
`plugins/shared/match-cases.json`. It never offers:

- a film found only by its title whose year is more than one off, since the title lookup
  takes no year
- a file with no lines, or one with under a quarter of the usual line count for its
  title and language (subtitles that cover only the foreign dialogue)
- a format HolyArrs cannot save (it saves srt, ass, ssa and vtt)

HolyArrs's `pt-br`, `zh-hans`, `zh-hant` and `es-419` are asked as SubtitleDB's `pb`,
`zh`, `zt` and `ea`. When HolyArrs picks a file, the plugin downloads it from
SubtitleDB and hands it over; HolyArrs saves it beside the video.

Every request carries `User-Agent: subtitledb-holyarrs/<version> (+https://thesubtitledb.org)`
and `client=holyarrs`. The file name, path and anything about the user stay in HolyArrs.

## Build and test

```bash
go vet ./... && go test ./...
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -mod=readonly -o plugin .
```

`go test` covers the ranking against the shared cases, the lookup order, the year
check, partial files, the hosts a download may use, and a whole job over a fake
HolyArrs hook. `plugins/hosts/holyarrs.py` runs it in a real HolyArrs: from a fresh
install it makes the owner, adds and scans the library folders, installs the plugin in
developer mode, adds the site, searches every file and checks each subtitle on disk.
Run it on the HolyArrs machine as HolyArrs's user:

```bash
python3 plugins/hosts/holyarrs.py --config /var/lib/holyarrs --plugin <folder with plugin,
  holyarrs-plugin.json and icon.png> --movies /data/movies --shows /data/tv
```

## Publishing

HolyArrs builds, signs and hosts plugins itself, from a tagged commit of a public
repo. The catalog entry in HolyArrs/HolyArrs-Plugins names this folder as `path` and
a tag `subtitledb-v<version>`, the form their check reads for a repo with several
plugins. `icon.png` is the TSDB concept mark; developer mode does not show it, only the
published listing.
