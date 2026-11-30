# Testing

Run from the repo root unless a `cd` is given. CI is `.github/workflows/ci.yml`, on every
pull request and on push to main. Every job blocks, and on main the `release` job runs
only after all of them pass. The browser extension has its own workflow,
`.github/workflows/extension.yml`, which runs only when the extension, `packages/core/src`
or `packages/subbot/src` changes; the root `npm test` leaves the extension out.

| Suite | Command | Proves | CI job |
|---|---|---|---|
| `packages/*/test/*.test.ts`, vitest | `npm test` | core (client, identify, match, convert, cache, session), the players, html5 and artplayer bindings, the loader and subbot packages (demuxers against media fixtures, scheduler, cue rules, the orchestrator against fake workers). Fetch is stubbed. `packages/core/test/shared-cases.test.ts` reads `plugins/shared/match-cases.json`, the ranking cases every plugin shares | `check`, after `npm run lint` and `npm run typecheck` |
| `packages/core/test/api.live.test.ts` | `npm run test:live` | the wire types in `packages/core/src/types.ts` against the live api.thesubtitledb.org | `live` |
| `e2e/*.spec.ts`, Playwright Chromium | `npx playwright install chromium` once, then `npm run e2e` | the example pages in a real browser against the live API, served on port 4173 with the CDN tree on 4174. Builds, vendors and builds the CDN tree first | `check`, after `npm run build` |
| `packages/loader/test/build.test.ts` | `npm run build && npm run build:cdn`, then `npx vitest run packages/loader/test/build.test.ts` | the CDN tree as a browser gets it: no bare specifier, no `import.meta` in the classic script, no empty file, the headers | `check` and `build` |
| `plugins/python/tests` | `cd plugins/python && python3 -m pytest` | the shared Python client that the Kodi and Bazarr plugins vendor | `python` |
| `plugins/bazarr/tests` | `cd plugins/bazarr && python3 -m pytest` | the Bazarr provider, `install.py`, and the release zip installing from where it unpacks | `python` |
| `plugins/holyarrs` | `cd plugins/holyarrs && go test ./...` | the HolyArrs plugin: the shared ranking cases, the lookup order, the year check, partial files, download hosts, and a whole job over a fake HolyArrs hook | `go` |
| `plugins/kodi/tests` | `cd plugins/kodi && python3 -m pytest` | the Kodi add-on logic and the addon.xml it ships | `python` |
| `plugins/dotnet/tests/packaging` | `cd plugins/dotnet && python3 -m pytest` | the zip layout and the Jellyfin repository manifest in `tools/build-plugins.py`, no compiler needed | `python` |
| `plugins/dotnet/tests/*`, xunit | `cd plugins/dotnet && dotnet test SubtitleDb.sln` | the C# client and finder, the Jellyfin and Emby providers, and the Jellyfin SYNCED track (Silero against ONNX Runtime's answers, the aligner, and whole syncs through ffmpeg, which must be on PATH). Warnings are errors | `dotnet` |
| `plugins/vlc/tests/run.lua` | `cd plugins/vlc && bash tests/get-lua.sh && tests/.lua/bin/lua tests/run.lua` | the VLC extension loaded with no `vlc` table, its own JSON decoder on the shared cases, and a scan for Lua 5.4-only syntax | `lua` |
| `e2e-bench/ia.spec.ts`, the SubBot bench | `npm run bench:ia`; `BENCH_CDN=https://cdn.thesubtitledb.org BENCH_LABEL=main npm run bench:ia` for the released loader | SubBot on films and episodes streamed from the Internet Archive, two minutes each in real time: time to live and to the first line, word error rate against a corpus file, decoder loops on screen, how far ahead of the playhead the lines reach. Needs a Chrome build with H.264 and AAC (Playwright's own is); results in `test-results/bench-ia/` | none: run by hand |
| `packages/extension/test/*.test.ts`, vitest | `cd packages/extension && npm test` | the browser extension: cue timing and markup, site title and episode detection, the match score, hearing-impaired text removal, style and settings parsing, every interface language against English, the manifest for each browser, the reproducible zip, the client name and User-Agent | `extension`: `unit` |
| `packages/extension/e2e/*.spec.ts`, Playwright Chromium | `cd packages/extension && node build.mjs && npm run e2e` | the built Chrome extension loaded into Chromium against the live API: search, suggestions to a show's seasons and episodes, load, sync, hide, appearance and presets, the bar on the video, theme and interface language, a local file, a video in an iframe, in a shadow root and in fullscreen, title detection on each supported site, and the AI subtitles worker bridge | `extension`: `chromium` |
| `packages/extension/e2e/firefox/run.mjs`, Firefox and geckodriver | `cd packages/extension && node build.mjs firefox && npm run e2e:firefox` | the Firefox build installed as a temporary add-on in real Firefox: search, load and the overlay against the live API. The job also runs `addons-linter` over the xpi | `extension`: `firefox` |
| `plugins/hosts/`, the live hosts harness | Actions > Live hosts > Run workflow (`.github/workflows/hosts.yml`) | each plugin installed into real Jellyfin, Emby, Kodi, VLC and Bazarr on GitHub runners, searching and downloading through the host against the live API. [plugins/hosts](../plugins/hosts/README.md) explains it | none: run by hand |
| `plugins/hosts/holyarrs.py` | on the HolyArrs machine, see [plugins/holyarrs](../plugins/holyarrs/README.md) | the HolyArrs plugin in a real HolyArrs from a fresh install: owner, library, developer install, the Plugin site, an automatic search for every film and episode, each subtitle checked on disk | none: run by hand |

The `python` job also runs `ruff check .` over every Python tree, `python3
tools/gen-languages.py --check` in `plugins/dotnet` (the C# language tables are generated
from the Python ones and checked in) and `python3 build.py` in `plugins/kodi`.

The `build` job runs `scripts/release.sh build`, which builds every file a release
publishes into `release/<tag>/` with its `SHA256SUMS`, and keeps them as the run's
`release` artifact. On main the `release` job publishes each tag that does not exist
yet: see [Releases](../README.md#releases).

Runtimes: Node 24; Python 3.9 or newer with `pytest` and `ruff`; the .NET 8 SDK;
`curl`, `make` and a C compiler for `get-lua.sh`, which builds Lua 5.4 into
`plugins/vlc/tests/.lua`. The hosts harness needs containers and runs only on GitHub.
Its `api` job, `python3 plugins/hosts/baseline.py`, needs only network: it asks the live
API for every sample by every route and exits 1 when one resolves to the wrong title or
is answered by another rung than the route should reach.
