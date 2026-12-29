--[[
 The VLC extension's tests.

    tests/get-lua.sh && tests/.lua/bin/lua tests/run.lua

 subtitledb.lua is loaded with `vlc` absent, which is the point: everything that
 decides anything has to work without a media player, and the parts that do not
 are the ones VLC itself is responsible for. The window's own tests put a stand-in
 `vlc` in place for their run and take it away after.

 The shared cases in plugins/shared/match-cases.json are read with the extension's
 own JSON decoder, so the fixture file is also the decoder's hardest test.
--]]

local failures, checks = 0, 0
local current = "?"

local function fail(message)
  failures = failures + 1
  print(string.format("  FAIL  %s: %s", current, message))
end

local function ok(condition, message)
  checks = checks + 1
  if not condition then fail(message or "assertion failed") end
end

local function equal(got, want, message)
  checks = checks + 1
  if got ~= want then
    fail(string.format("%s: got %s, wanted %s", message or "not equal",
                       tostring(got), tostring(want)))
  end
end

local function near(got, want, message)
  checks = checks + 1
  if math.abs(got - want) > 1e-9 then
    fail(string.format("%s: got %s, wanted %s", message or "not close",
                       tostring(got), tostring(want)))
  end
end

local function test(name, body)
  current = name
  local success, err = pcall(body)
  if not success then fail("error: " .. tostring(err)) end
end

-- VLC is not here. Anything reaching for it is a bug in the file, not in the test.
local here = arg[0]:match("^(.*)[/\\][^/\\]*$") or "."
dofile(here .. "/../subtitledb.lua")
local S = SubtitleDb

-- ---------------------------------------------------------------- the decoder

test("json reads the shapes the API sends", function()
  local value = S.json.decode('{"total": 3, "results": [{"imdb": "tt1", "year": 2023}]}')
  equal(value.total, 3)
  equal(value.results[1].imdb, "tt1")
  equal(value.results[2], nil)
end)

test("json keeps null distinct from a missing key", function()
  -- season null and no season at all mean different things: one is a film, the
  -- other is a row sub_meta has no entry for.
  local value = S.json.decode('{"season": null}')
  ok(value.season == S.json.null, "null decoded as something else")
  equal(S.get(value, "season"), nil)
  equal(S.get(value, "episode"), nil)
end)

test("json reads escapes, including the ones outside the BMP", function()
  equal(S.json.decode('"a\\nb"'), "a\nb")
  equal(S.json.decode('"\\u00e9"'), "\195\169")
  equal(S.json.decode('"\\ud83c\\udfac"'), "\240\159\142\172")
  equal(S.json.decode('"a\\/b"'), "a/b")
end)

test("json refuses what it cannot read rather than guessing", function()
  -- A decoder that guesses turns a broken answer into wrong subtitles.
  for _, bad in ipairs({ "", "{", "[1,]", '{"a"}', "tru", '{"a":1} trailing', "'x'" }) do
    local value, err = S.json.decode(bad)
    ok(value == nil, "accepted " .. string.format("%q", bad))
    ok(type(err) == "string" and #err > 0, "no message for " .. string.format("%q", bad))
  end
end)

test("json reads numbers the way the API writes them", function()
  equal(S.json.decode("[1]")[1], 1)
  near(S.json.decode("[23.976]")[1], 23.976)
  equal(S.json.decode("[-5]")[1], -5)
  near(S.json.decode("[1e3]")[1], 1000)
end)

-- --------------------------------------------------------------- the fixtures

local function read_file(path)
  local file = assert(io.open(path, "rb"), "cannot open " .. path)
  local body = file:read("*a")
  file:close()
  return body
end

local cases = assert(S.json.decode(read_file(here .. "/../../shared/match-cases.json")),
                     "the shared cases did not decode")

test("similarity agrees with the other languages", function()
  for _, case in ipairs(cases.similarity) do
    current = "similarity: " .. (case.why or (case.a .. " ~ " .. case.b))
    local got = S.similarity(case.a, case.b)
    if S.get(case, "min") then
      ok(got >= case.min - 1e-9, string.format("%.3f is under %.3f", got, case.min))
    end
    if S.get(case, "max") then
      ok(got <= case.max + 1e-9, string.format("%.3f is over %.3f", got, case.max))
    end
  end
end)

test("a file name carries a release the way it does everywhere else", function()
  for _, case in ipairs(cases.carries_release) do
    current = "carries release: " .. (case.why or case.release)
    equal(S.carries_release(case.release, S.get(case, "title"), S.get(case, "episode_title")),
          case.expect)
  end
end)

test("subtitles rank the way they do everywhere else", function()
  for _, case in ipairs(cases.subtitle_ranking) do
    current = "subtitle ranking: " .. case.why
    local options = case.options
    local hint = {
      title = S.get(options, "title"),
      release = S.get(options, "release"),
      season = S.get(options, "season"),
      episode = S.get(options, "episode"),
    }
    local opts = {
      languages = S.get(options, "languages") or {},
      hearing_impaired = S.get(options, "hearing_impaired"),
      formats = S.get(options, "formats"),
    }
    local ranked, unrenderable = S.rank(case.subtitles, hint, opts)
    local got = {}
    for _, candidate in ipairs(ranked) do got[#got + 1] = candidate.id end
    equal(#got, #case.expect_order, "wrong number of candidates")
    for i, want in ipairs(case.expect_order) do
      equal(got[i], want, "position " .. i)
    end
    if S.get(case, "expect_unrenderable") then
      equal(unrenderable, case.expect_unrenderable)
    end
    if S.get(case, "expect_same_release") then
      local same = {}
      for _, candidate in ipairs(ranked) do
        if string.find(candidate.reason, "same release", 1, true) then same[#same + 1] = candidate.id end
      end
      equal(#same, #case.expect_same_release, "same release count")
      for i, want in ipairs(case.expect_same_release) do equal(same[i], want, "same release " .. i) end
    end
  end
end)

test("languages resolve to the same names", function()
  for _, case in ipairs(cases.languages) do
    -- The extension carries names for the codes it lists in its dropdowns, and
    -- resolves nothing else: the three-letter and regional spellings are a media
    -- server's problem, and VLC has no media server.
    local code = S.get(case, "code")
    if code and S.language_name(code) then
      equal(S.language_name(code), case.name, "name for " .. code)
    end
  end
end)

-- --------------------------------------------------------------- the filename

test("a film name gives up its title and year", function()
  local got = S.parse_filename("/media/Anatomy.of.a.Fall.2023.1080p.BluRay.x264-KOVAL.mkv")
  equal(got.title, "Anatomy of a Fall")
  equal(got.year, 2023)
  equal(got.season, nil)
  equal(got.group, "KOVAL")
  equal(got.container, "mkv")
end)

test("an episode name gives up its numbers", function()
  local got = S.parse_filename("Breaking.Bad.S05E14.1080p.BluRay.x264-DEMAND.mkv")
  equal(got.title, "Breaking Bad")
  equal(got.season, 5)
  equal(got.episode, 14)
end)

test("the other ways an episode is written", function()
  for _, case in ipairs({
    { "Show.1x02.mkv", 1, 2 },
    { "Show.Season 3 Episode 7.mkv", 3, 7 },
    { "Show.s01.e02.mkv", 1, 2 },
    { "Show.S01E02E03.mkv", 1, 2 },
  }) do
    current = "episode marker: " .. case[1]
    local got = S.parse_filename(case[1])
    equal(got.season, case[2], "season")
    equal(got.episode, case[3], "episode")
  end
end)

test("WEB-DL is not a release group called DL", function()
  local got = S.parse_filename("Some.Film.2019.1080p.WEB-DL.mkv")
  equal(got.group, nil)
  equal(got.title, "Some Film")
  local other = S.parse_filename("Some.Film.2019.1080p.Blu-Ray.mkv")
  equal(other.group, nil)
end)

test("a series called 2012 is not a year", function()
  local got = S.parse_filename("2012.S01E01.720p.mkv")
  equal(got.title, "2012")
  equal(got.year, nil)
  equal(got.season, 1)
end)

test("a resolution is not a year", function()
  equal(S.parse_filename("Film.2160p.mkv").year, nil)
  equal(S.parse_filename("Film.1080p.x264.mkv").year, nil)
end)

test("a url is read as the file at the end of it", function()
  equal(S.basename("https://host/path/The%20Matrix%201999.mkv?token=abc"),
        "The Matrix 1999.mkv")
  local got = S.parse_filename("file:///media/The%20Matrix.1999.mkv")
  equal(got.title, "The Matrix")
  equal(got.year, 1999)
end)

test("a name with nothing in it does not throw", function()
  for _, input in ipairs({ "", "x", "....mkv", "/", "file://" }) do
    current = "empty name: " .. string.format("%q", input)
    local got = S.parse_filename(input)
    ok(type(got.title) == "string", "no title field")
  end
end)

-- -------------------------------------------------------------------- the API

test("a request names the route the API serves and identifies the client", function()
  local url = S.build_url("/v1/by-title", { { "q", "anatomy of a fall" } })
  ok(url:find("/v1/by-title", 1, true) ~= nil, "wrong path: " .. url)
  ok(url:find("q=anatomy%%20of%%20a%%20fall") ~= nil, "query not encoded: " .. url)
  ok(url:find("client=vlc", 1, true) ~= nil, "no client parameter")
end)

test("an empty parameter is left off rather than sent empty", function()
  -- lang= is not "no language filter", it is a filter for the empty language.
  local url = S.build_url("/v1/by-imdb/1", { { "lang", nil }, { "limit", 100 } })
  ok(url:find("lang=") == nil, "an empty lang was sent: " .. url)
  ok(url:find("limit=100", 1, true) ~= nil)
end)

test("the ladder asks by id first, then falls back to the title", function()
  local asked = {}
  local saved = S.fetch
  S.fetch = function(url)
    asked[#asked + 1] = url
    if url:find("by-imdb/17009710", 1, true) then
      return '{"title":{},"subtitles":{"items":[{"id":1,"language":"en","format":"srt",'
        .. '"cues":900,"download_url":"https://api.thesubtitledb.org/get/1"}]}}'
    end
    return '{"error":"not_found","message":"no such title"}'
  end
  local found = S.search({ imdb_id = "tt17009710" }, { languages = { "en" } })
  S.fetch = saved
  equal(#found, 1)
  equal(#asked, 1, "a title lookup was made even though the id answered")
end)

test("the answer says which title it was for", function()
  -- Found by the live run: "Friends" resolved to another show, and the list gave
  -- no sign of it.
  local saved = S.fetch
  S.fetch = function()
    return '{"title":{"imdb":"tt26591147","name":"Matlock","year":2024},'
      .. '"subtitles":{"items":[{"id":1,"language":"en","format":"srt","cues":900}]}}'
  end
  local _, _, info = S.search({ title = "Friends", season = 1, episode = 1 }, { languages = { "en" } })
  S.fetch = saved
  equal(S.get(info.title, "imdb"), "tt26591147")
  equal(S.title_line(info.title), " for Matlock (2024)")
  equal(S.title_line(nil), "")
end)

test("one request per language, a fan-out we choose not one lang forces", function()
  local langs = {}
  local saved = S.fetch
  S.fetch = function(url)
    langs[#langs + 1] = url:match("lang=(%w+)")
    local id = #langs
    return string.format('{"title":{},"subtitles":{"items":[{"id":%d,"language":"%s",'
      .. '"format":"srt","cues":900}]}}', id, langs[#langs])
  end
  local found = S.search({ imdb_id = "tt1" }, { languages = { "fr", "en" } })
  S.fetch = saved
  equal(#langs, 2)
  equal(langs[1], "fr")
  equal(#found, 2)
  equal(S.get(found[1].row, "language"), "fr", "the caller's language order was lost")
end)

test("an explicit tmdb id leads, and a 404 there falls through to imdb", function()
  -- tmdb is the headline key, but its map is only partial, so by-tmdb 404s for many
  -- ids and the imdb rung answers.
  local asked = {}
  local saved = S.fetch
  S.fetch = function(url)
    asked[#asked + 1] = url
    if url:find("by-tmdb", 1, true) then
      return '{"error":"not_found","message":"no map"}'
    end
    return '{"title":{},"subtitles":{"items":[{"id":3,"language":"en","format":"srt","cues":900}]}}'
  end
  local found, _, info = S.search({ tmdb_id = 603, imdb_id = "tt1" }, { languages = { "en" } })
  S.fetch = saved
  equal(#found, 1)
  equal(info.tier, "explicit-imdb")
  ok(asked[1]:find("by-tmdb/603", 1, true) ~= nil, "tmdb was not tried first")
end)

test("the tmdb rung takes the typed path", function()
  local asked = {}
  local saved = S.fetch
  S.fetch = function(url)
    asked[#asked + 1] = url
    return '{"title":{},"subtitles":{"items":[{"id":3,"language":"en","format":"srt","cues":900}]}}'
  end
  S.search({ tmdb_id = 603, tmdb_type = "movie" }, { languages = { "en" } })
  S.search({ tmdb_id = 1396, season = 2, episode = 3 }, { languages = { "en" } })
  S.search({ tmdb_id = 603 }, { languages = { "en" } })
  S.fetch = saved
  ok(asked[1]:find("/v1/by-tmdb/movie/603?", 1, true) ~= nil, "a film missed the movie path")
  ok(asked[2]:find("/v1/by-tmdb/tv/1396/season/2/episode/3?", 1, true) ~= nil,
    "an episode missed the tv path")
  ok(asked[3]:find("/v1/by-tmdb/603?", 1, true) ~= nil, "no type took a typed path")
end)

test("a title missing on the typed path is not asked again", function()
  local asked = {}
  local saved = S.fetch
  S.fetch = function(url)
    asked[#asked + 1] = url
    return '{"error":"not_found","message":"no title mapped to tmdb id 9"}'
  end
  S.search({ tmdb_id = 9, tmdb_type = "movie" }, { languages = { "en" } })
  S.fetch = saved
  ok(asked[1]:find("/v1/by-tmdb/movie/9?", 1, true) ~= nil, "the movie path was not asked")
  ok(asked[2] == nil or asked[2]:find("by-tmdb", 1, true) == nil, "the untyped path was asked")
end)

test("an episode drills by title on the season and episode numbers", function()
  local asked = {}
  local saved = S.fetch
  S.fetch = function(url)
    asked[#asked + 1] = url
    return '{"title":{},"subtitles":{"items":[{"id":7,"language":"en",'
      .. '"format":"srt","cues":900,"season":5,"episode":14}]}}'
  end
  local found, _, info = S.search(
    { title = "Breaking Bad", season = 5, episode = 14 }, { languages = { "en" } })
  S.fetch = saved
  equal(#found, 1)
  equal(found[1].id, 7)
  equal(info.tier, "title")
  ok(asked[1]:find("/season/5/episode/14", 1, true) ~= nil, "the drill was not in the path")
end)

test("an answer that is not JSON is reported, not swallowed", function()
  local saved = S.fetch
  S.fetch = function() return "<html>502 Bad Gateway</html>" end
  local found, err = S.search({ imdb_id = "tt1" }, { languages = {} })
  S.fetch = saved
  ok(err ~= nil and err:find("unreadable", 1, true) ~= nil, "not the parse error: " .. tostring(err))
  equal(#found, 0)
end)

--- A fetch that pages the way the API does: at most `limit` rows, from `offset`.
local function paged(total, asked, honour_offset)
  return function(url)
    asked[#asked + 1] = url
    local offset = honour_offset == false and 0 or tonumber(url:match("offset=(%d+)") or "0")
    local rows = {}
    for id = offset + 1, math.min(offset + tonumber(url:match("limit=(%d+)")), total) do
      rows[#rows + 1] = string.format('{"id":%d,"language":"en","format":"srt","cues":900}', id)
    end
    return string.format('{"title":{},"subtitles":{"total":%d,"items":[%s]}}',
      total, table.concat(rows, ","))
  end
end

test("with no language chosen it asks once, unfiltered", function()
  -- ipairs reads { nil } as empty, so this once asked nothing and said "no answer".
  local asked, saved = {}, S.fetch
  S.fetch = paged(3, asked)
  local found, err = S.search({ imdb_id = "tt1" }, { languages = {} })
  S.fetch = saved
  equal(err, nil)
  equal(#found, 3)
  equal(#asked, 1)
  ok(asked[1]:find("lang=", 1, true) == nil, "a language was sent: " .. asked[1])
end)

test("a long list is read past the first hundred", function()
  -- The API sends rows in the order they were added, so the one in sync with the
  -- file can sit on page three. The Matrix has 147 English rows.
  local asked, saved = {}, S.fetch
  S.fetch = paged(250, asked)
  local found = S.search({ imdb_id = "tt1" }, { languages = { "en" }, limit = 500 })
  S.fetch = saved
  equal(#found, 250)
  equal(#asked, 3)
  ok(asked[1]:find("offset=", 1, true) == nil, "the first page carried an offset")
  ok(asked[3]:find("limit=100&offset=200", 1, true) ~= nil, asked[3])
end)

test("the limit ends the read", function()
  local asked, saved = {}, S.fetch
  S.fetch = paged(1000, asked)
  local found = S.search({ imdb_id = "tt1" }, { languages = { "en" }, limit = 150 })
  S.fetch = saved
  equal(#found, 150)
  equal(#asked, 2)
  ok(asked[2]:find("limit=50&offset=100", 1, true) ~= nil, asked[2])
end)

test("a page that brings nothing new ends the read", function()
  -- What a server that ignored offset would send, and what one past its offset cap
  -- does send. Reading on would ask the same page again until the limit.
  local asked, saved = {}, S.fetch
  S.fetch = paged(1000, asked, false)
  local found = S.search({ imdb_id = "tt1" }, { languages = { "en" }, limit = 500 })
  S.fetch = saved
  equal(#found, 100)
  equal(#asked, 2)
end)

test("a setting is read as rows per language", function()
  equal(S.per_language(nil), 500)
  equal(S.per_language(""), 500)
  equal(S.per_language("junk"), 500)
  equal(S.per_language("300"), 300)
  equal(S.per_language(0), 100)
  equal(S.per_language("99999"), 2000)
end)

-- ------------------------------------------------------------- where it lands

test("a download is named so VLC picks it up on its own next time", function()
  local candidate = { id = 7, row = { format = "srt", language = "en" } }
  equal(S.target_path("file:///media/Film.2023.mkv", candidate, true, "/tmp"),
        "/media/Film.2023.en.srt")
end)

test("a language that is no code, and an odd id, never shape the path", function()
  for _, language in ipairs({ "../../x", "en/../x", "english", "e", "e1", "en\n", "",
                               "x\\..\\..\\folder\\evil.bat\0", "en\0", "..", "c:", "e:n" }) do
    local candidate = { id = 7, row = { format = "srt", language = language } }
    equal(S.target_path("file:///media/Film.mkv", candidate, true, "/tmp"),
          "/media/Film.und.srt", language)
  end
  local candidate = { id = 7, row = { format = "srt", language = "fil" } }
  equal(S.target_path("file:///media/Film.mkv", candidate, true, "/tmp"), "/media/Film.fil.srt")
  candidate.id = "../a/_kOV-7"
  equal(S.target_path(nil, candidate, true, "/cfg"), "/cfg/subtitledb-a_kOV-7.srt")
  candidate.id = "x\\..\\..\\c:evil.bat\0"
  equal(S.target_path(nil, candidate, true, "/cfg"), "/cfg/subtitledb-xcevilbat.srt")
  candidate.row.format = "bat\0"
  equal(S.target_path("file:///C:/m/Film.mkv", candidate, true, "/cfg"), "C:\\m\\Film.fil.srt")
end)

test("a message is never drawn as HTML", function()
  equal(S.plain_text("3 subtitles for <b>Film</b> (2023)"), "3 subtitles for (b)Film(/b) (2023)")
end)

test("the stored format is kept, because it decides the parser", function()
  local candidate = { id = 7, row = { format = "ass", language = "fr" } }
  equal(S.target_path("file:///media/Film.mkv", candidate, true, "/tmp"),
        "/media/Film.fr.ass")
end)

test("a stream that is not a local file falls back to VLC's own directory", function()
  local candidate = { id = 7, row = { format = "srt", language = "en" } }
  equal(S.target_path("https://host/Film.mkv", candidate, true, "/cfg"),
        "/cfg/subtitledb-7.srt")
end)

test("on Windows the URI carries a drive letter, and the path starts there", function()
  -- file:///C:/... minus the scheme is /C:/..., which is no path on Windows, and
  -- VLC there loads a subtitle from C:\x\Film.en.srt but not from C:/x/Film.en.srt.
  local candidate = { id = 7, row = { format = "srt", language = "en" } }
  equal(S.target_path("file:///C:/Users/x/Film.mkv", candidate, true, "C:\\tmp"),
        "C:\\Users\\x\\Film.en.srt")
  equal(S.target_path("file:///C:/x/Am%C3%A9lie%20%282001%29/Am%C3%A9lie.2001.mkv",
                      candidate, true, "C:\\tmp"),
        "C:\\x\\Amélie (2001)\\Amélie.2001.en.srt")
end)

test("a share gets back the two slashes the scheme took, as backslashes", function()
  local candidate = { id = 7, row = { format = "srt", language = "en" } }
  equal(S.target_path("file://server/share/Film.mkv", candidate, true, "/tmp"),
        "\\\\server\\share\\Film.en.srt")
end)

test("a name the index has no title for is said to be missing, not an outage", function()
  -- VLC's stream comes back empty for a 404 and for a dead host alike, and the
  -- extension used to report both as no answer from the API.
  local saved = S.fetch
  local miss = S.NO_ANSWER .. S.API_BASE
  S.fetch = function(url)
    if url:find(S.PROBE_PATH, 1, true) then return '{"title":{}}' end
    return nil, miss
  end
  equal(S.explain_miss(miss, { title = "Qwxvbn Kfjtrl" }), "No title matched Qwxvbn Kfjtrl")
  equal(S.explain_miss(miss, { imdb_id = "tt0000001" }), "No title matched tt0000001")
  S.fetch = function() return nil, miss end
  equal(S.explain_miss(miss, { title = "Qwxvbn Kfjtrl" }), "SubtitleDB did not answer")
  S.fetch = saved
  equal(S.explain_miss("unreadable answer: x", { title = "Film" }), "unreadable answer: x")
end)

-- ------------------------------------------------------ what VLC hands over

test("an episode is searched by its series, not the title VLC rewrote", function()
  -- VLC 3's own file name reader turns the title of Show.S01E01.mkv into
  -- "Show S01E01", which matches no title: the live run against 3.0.20 got a 404.
  local parsed = S.parse_filename("file:///tv/Game.of.Thrones.S01E01.720p.HDTV.x264-GROUP.mkv")
  local meta = { title = "Game of Thrones S01E01", showName = "Game of Thrones ",
                 seasonNumber = "01", episodeNumber = "01" }
  equal(S.guess_title(meta, parsed), "Game of Thrones")
  equal(S.guess_title({ showName = " Game of Thrones " }, { season = 1, episode = 1 }),
        "Game of Thrones", "showName when the name gave no title")
end)

test("a film keeps the title its file carries", function()
  local parsed = S.parse_filename("file:///films/Matrix.1999.1080p.mkv")
  equal(S.guess_title({ title = "The Matrix" }, parsed), "The Matrix")
  equal(S.guess_title({}, parsed), parsed.title)
end)

test("a download is loaded through whichever call this VLC has", function()
  -- vlc.player is VLC 4. VLC 3 has vlc.input.add_subtitle and nothing else: the live
  -- run against 3.0.20 saved the file and reported it loaded when it was not.
  local got = {}
  local function add(path, select) got[#got + 1] = { path, select } end
  ok(S.load_subtitle({ player = { add_subtitle = add } }, "/a.srt"), "VLC 4 call not used")
  ok(S.load_subtitle({ input = { add_subtitle = add } }, "/b.srt"), "VLC 3 call not used")
  equal(got[2] and got[2][1], "/b.srt")
  equal(got[2] and got[2][2], true, "not selected")
  ok(not S.load_subtitle({ input = { add_subtitle = function() error("no current input") end } },
                         "/c.srt"), "a call that raised reads as loaded")
  ok(not S.load_subtitle({}, "/d.srt"), "no call at all reads as loaded")
end)

-- ------------------------------------------------------------- what VLC needs

test("the file gives VLC the entry points it looks for", function()
  for _, name in ipairs({ "descriptor", "activate", "deactivate", "close", "menu",
                          "trigger_menu", "meta_changed", "input_changed" }) do
    ok(type(_G[name]) == "function", name .. " is missing")
  end
  local d = descriptor()
  equal(d.title, "SubtitleDB")
  local listens = false
  for _, capability in ipairs(d.capabilities or {}) do
    listens = listens or capability == "input-listener"
  end
  ok(listens, "input_changed is only called for an input-listener")
end)

-- ------------------------------------------------------------- the downloads

test("a download names this extension, wherever the address already has a query", function()
  equal(S.with_client("https://api.thesubtitledb.org/get/7"),
        "https://api.thesubtitledb.org/get/7?client=vlc")
  equal(S.with_client("https://api.thesubtitledb.org/get/7?ext=srt"),
        "https://api.thesubtitledb.org/get/7?ext=srt&client=vlc")
  equal(S.with_client("https://api.thesubtitledb.org/get/7#top"),
        "https://api.thesubtitledb.org/get/7?client=vlc#top")
end)

test("only the API's own hosts are downloaded from", function()
  ok(S.ours("https://api.thesubtitledb.org/get/7"), "the API host")
  ok(S.ours("https://files.thesubtitledb.org/x.srt"), "the files host")
  ok(S.ours("https://API.thesubtitledb.org:443/get/7"), "case and port")
  for _, url in ipairs({ "https://evil.example/x.srt", "https://thesubtitledb.org.evil.example/x",
                         "https://evilthesubtitledb.org/x", "https://api.thesubtitledb.org@evil.example/x",
                         "file:///etc/passwd", "", nil }) do
    ok(not S.ours(url), "took " .. tostring(url))
  end
  ok(not S.ours("http://files.thesubtitledb.org/x.srt"), "plain http")
end)

test("a mirror has the one host its address names", function()
  local saved = S.API_BASE
  S.API_BASE = "https://subs.example.co.uk"
  ok(S.ours("https://subs.example.co.uk/get/7"), "the mirror")
  ok(not S.ours("http://subs.example.co.uk/get/7"), "plain http")
  ok(not S.ours("https://other.co.uk/get/7"), "another host")
  ok(not S.ours("https://files.thesubtitledb.org/x.srt"), "not the mirror's")
  S.API_BASE = "http://192.168.1.5:8080"
  ok(S.ours("http://192.168.1.5:8080/get/7"), "a mirror on http")
  S.API_BASE = saved
end)

test("a web page or an empty body is not a subtitle", function()
  equal(S.not_a_subtitle("<!DOCTYPE html><html><body>Sign in</body></html>"), "a web page")
  equal(S.not_a_subtitle("\n  <HTML><head>"), "a web page")
  equal(S.not_a_subtitle(""), "an empty file")
  equal(S.not_a_subtitle(" \r\n"), "an empty file")
  equal(S.not_a_subtitle("\239\187\1911\n00:00:01,000 --> 00:00:02,000\nhi\n"), nil)
  equal(S.not_a_subtitle("1\n00:00:01,000 --> 00:00:02,000\n<i>hi</i>\n"), nil)
  equal(S.not_a_subtitle("WEBVTT\n"), nil)
  equal(S.not_a_subtitle("[Script Info]\n"), nil)
end)

--- VLC's variables and stream, recording the User-Agent each request went out with.
local function fake_net(vars, body)
  local state = { vars = vars, seen = {} }
  state.vlc = {
    object = { libvlc = function() return "libvlc" end },
    var = {
      get = function(_, name)
        if state.vars[name] == nil then error("variable " .. name .. " does not exist") end
        return state.vars[name]
      end,
      set = function(_, name, value) state.vars[name] = value end,
      create = function(_, name, value) state.vars[name] = value end,
    },
    misc = { version = function() return "3.0.20 Vetinari" end },
    stream = function()
      state.seen[#state.seen + 1] = state.vars["http-user-agent"]
      if body == nil then error("connection refused") end
      local done = false
      return { read = function()
        if done then return nil end
        done = true
        return body
      end }
    end,
  }
  return state
end

local OURS = "subtitledb-vlc/" .. S.VERSION .. " (+https://thesubtitledb.org)"

test("a request goes out with our User-Agent and VLC's own comes back after", function()
  local net = fake_net({ ["http-user-agent"] = "VLC/3.0.20 LibVLC/3.0.20" }, "body")
  vlc = net.vlc
  equal(S.fetch("https://api.thesubtitledb.org/v1/by-imdb/1"), "body")
  equal(net.seen[1], OURS)
  equal(net.vars["http-user-agent"], "VLC/3.0.20 LibVLC/3.0.20")
  vlc = nil
end)

test("without the variable, VLC's default is what is left behind", function()
  local net = fake_net({}, "body")
  vlc = net.vlc
  equal(S.fetch("https://api.thesubtitledb.org/v1/by-imdb/1"), "body")
  equal(net.seen[1], OURS)
  equal(net.vars["http-user-agent"], "VLC/3.0.20 LibVLC/3.0.20")
  vlc = nil
end)

test("a request that throws still puts VLC's User-Agent back", function()
  local net = fake_net({ ["http-user-agent"] = "VLC/3.0.20 LibVLC/3.0.20" }, nil)
  vlc = net.vlc
  local ok = pcall(S.fetch, "https://api.thesubtitledb.org/v1/by-imdb/1")
  equal(ok, false)
  equal(net.vars["http-user-agent"], "VLC/3.0.20 LibVLC/3.0.20")
  vlc = nil
end)

test("an answer is read up to a limit", function()
  local net, saved = fake_net({}, "body"), S.MAX_BODY
  vlc = net.vlc
  S.MAX_BODY = 3
  local body, err = S.fetch("https://api.thesubtitledb.org/v1/by-imdb/1")
  S.MAX_BODY = saved
  equal(body, nil)
  equal(err, "The answer is too large")
  equal(net.vars["http-user-agent"], "VLC/3.0.20 LibVLC/3.0.20")
  vlc = nil
end)

--- Enough of VLC for the window: widgets keep what is put in them, and the item
--- playing can be swapped for the next one in the playlist.
local function fake_vlc(uri)
  local state = { uri = uri, widgets = {}, files = {}, loaded = {} }
  local Widget = {}
  Widget.__index = Widget
  function Widget:set_text(text) self.text = text end
  function Widget:get_text() return self.text end
  function Widget:clear() self.values = {} end
  function Widget:add_value(label, id) self.values[#self.values + 1] = { label = label, id = id } end
  -- Only the calls VLC's own widgets have, so a call to one it lacks fails here too.
  -- A dropdown starts on the first value added, and only the user moves it.
  function Widget:get_value() return self.picked or (self.values[1] and self.values[1].id) or -1 end
  function Widget:get_selection() return self.selection end
  local function add(kind)
    return function(_, text)
      local widget = setmetatable({ kind = kind, text = text, first = text, values = {} }, Widget)
      state.widgets[#state.widgets + 1] = widget
      return widget
    end
  end
  local Dialog = { add_label = add("label"), add_text_input = add("input"),
                   add_button = add("button"), add_dropdown = add("dropdown"),
                   add_list = add("list"), delete = function() end }
  Dialog.__index = Dialog
  local function file(path)
    return { write = function(_, body) state.files[path] = body end, close = function() end }
  end
  state.vlc = {
    dialog = function() state.widgets = {} return setmetatable({}, Dialog) end,
    input = {
      item = function()
        if not state.uri then return nil end
        return { uri = function() return state.uri end, metas = function() return {} end }
      end,
      add_subtitle = function(path) state.loaded[#state.loaded + 1] = path end,
    },
    config = { userdatadir = function() return "/cfg" end },
    io = { open = function(path, mode)
      if mode == "wb" then return file(path) end
      return nil
    end },
    msg = { info = function() end },
  }
  function state.find(kind, nth)
    local seen = 0
    for _, widget in ipairs(state.widgets) do
      if widget.kind == kind then
        seen = seen + 1
        if seen == (nth or 1) then return widget end
      end
    end
  end
  function state.message()
    for _, widget in ipairs(state.widgets) do
      if widget.kind == "label" and widget.first == "Ready" then return widget.text end
    end
  end
  return state
end

local SUBTITLE = "1\n00:00:01,000 --> 00:00:02,000\nhello\n"

--- A fetch that answers every lookup with one row and every download with `body`.
local function serving(asked, body, url)
  return function(address)
    asked[#asked + 1] = address
    if address:find("/get/", 1, true) or address:find("evil", 1, true) then return body end
    return '{"title":{"name":"Show"},"subtitles":{"total":1,"items":[{"id":5,"language":"en",'
      .. '"format":"srt","cues":900,"season":1,"episode":1,"download_url":"'
      .. (url or "https://api.thesubtitledb.org/get/5") .. '"}]}}'
  end
end

--- The window open on `uri`, one search run, and its first row picked.
local function searched(uri, body, url)
  local state = fake_vlc(uri)
  vlc = state.vlc
  state.asked = {}
  S.fetch = serving(state.asked, body or SUBTITLE, url)
  activate()
  search_this_file()
  local list = state.find("list")
  list.selection = { [1] = list.values[1] and list.values[1].label }
  return state
end

--- A test of the window. The stand-in VLC goes away after it, failed or not.
local function window_test(name, body)
  local saved = S.fetch
  test(name, body)
  S.fetch, vlc = saved, nil
end

window_test("the next item in the playlist clears the results and fills the form in again", function()
  local state = searched("file:///tv/Show.S01E01.mkv")
  equal(#state.find("list").values, 1, "the search listed nothing")
  state.uri = "file:///tv/Show.S01E02.mkv"
  input_changed()
  equal(#state.find("list").values, 0, "the last item's results are still listed")
  equal(state.find("input", 1).text, "Show")
  equal(state.find("input", 3).text, "2", "the episode")
  download_selected()
  equal(state.message(), "Pick one first")
  equal(next(state.files), nil, "a file was written")
end)

window_test("a download goes beside the file it was searched for, and only plays there", function()
  -- With the window left open into the next episode, it once saved the first
  -- episode's subtitle as the second's and loaded it into the second.
  local state = searched("file:///tv/Show.S01E01.mkv")
  state.uri = "file:///tv/Show.S01E02.mkv"
  download_selected()
  equal(state.files["/tv/Show.S01E01.en.srt"], SUBTITLE)
  equal(state.files["/tv/Show.S01E02.en.srt"], nil)
  equal(#state.loaded, 0, "loaded into another video")
  equal(state.message(), "Saved: /tv/Show.S01E01.en.srt")
end)

window_test("a download asks with the client and loads into the video it is for", function()
  local state = searched("file:///tv/Show.S01E01.mkv")
  download_selected()
  equal(state.asked[#state.asked], "https://api.thesubtitledb.org/get/5?client=vlc")
  equal(state.loaded[1], "/tv/Show.S01E01.en.srt")
  equal(state.message(), "Saved and loaded: /tv/Show.S01E01.en.srt")
end)

window_test("a web page sent as a subtitle is not saved", function()
  local state = searched("file:///tv/Show.S01E01.mkv", "<!DOCTYPE html><html>Log in</html>")
  download_selected()
  equal(next(state.files), nil, "the page was written beside the video")
  equal(state.message(), "The download was a web page, not a subtitle")
end)

window_test("an address off the API's hosts is not asked at all", function()
  local state = searched("file:///tv/Show.S01E01.mkv", SUBTITLE, "https://evil.example/5.srt")
  local before = #state.asked
  download_selected()
  equal(#state.asked, before, "the address was fetched")
  equal(state.message(), "The API address is https://api.thesubtitledb.org, so downloads from https://evil.example are refused")
end)

window_test("a download refused for http says so", function()
  local state = searched("file:///tv/Show.S01E01.mkv", SUBTITLE, "http://api.thesubtitledb.org/get/5")
  download_selected()
  equal(state.message(), "The API address is https://api.thesubtitledb.org, so downloads from http://api.thesubtitledb.org are refused")
end)

window_test("the window opens on the languages in the settings", function()
  local state = fake_vlc("file:///tv/Show.S01E01.mkv")
  local saved_open = state.vlc.io.open
  state.vlc.io.open = function(path, mode)
    if mode == "wb" then return saved_open(path, mode) end
    local text = "language=fr\nlanguage2=pb\nsave_next_to_video=false\noverwrite=true\n"
    return { read = function() return text end, close = function() end }
  end
  vlc = state.vlc
  activate()
  local function first(nth) return state.find("dropdown", nth).values[1].label end
  equal(first(1), "French")
  equal(first(2), "Portuguese (Brazil)")
  equal(first(3), "None")
  equal(#state.find("dropdown", 1).values, #S.LANGUAGES + 1, "a language is missing or listed twice")
  show_config()
  equal(first(1), "French")
  equal(first(4), "No, keep it with VLC's settings")
  equal(first(5), "Yes")
end)

window_test("a language picked in the window is the one searched", function()
  local state = fake_vlc("file:///tv/Show.S01E01.mkv")
  vlc = state.vlc
  state.asked = {}
  S.fetch = serving(state.asked, SUBTITLE)
  activate()
  local dropdown = state.find("dropdown", 1)
  for _, value in ipairs(dropdown.values) do
    if value.label == "German" then dropdown.picked = value.id end
  end
  search_this_file()
  ok(state.asked[1]:find("lang=de", 1, true) ~= nil, "asked " .. state.asked[1])
end)

test("VLC's scan can read it, in a Lua state with no libraries", function()
  -- To list the extension, VLC runs the file and calls descriptor() in a state it
  -- opened no libraries in (ScanLuaCallback, modules/lua/extension.c). Strings lose
  -- their methods here too, as they have none there.
  local env = {}
  local source = read_file(here .. "/../subtitledb.lua")
  local chunk
  if setfenv then
    chunk = setfenv(assert(loadstring(source, "@subtitledb.lua")), env)
  else
    chunk = assert(load(source, "@subtitledb.lua", "t", env))
  end
  local meta = getmetatable("")
  local methods = meta.__index
  meta.__index = nil
  local loaded, err = pcall(chunk)
  local described, d
  if loaded then described, d = pcall(env.descriptor) end
  meta.__index = methods
  ok(loaded, "the file fails to load: " .. tostring(err))
  ok(described, "descriptor() fails: " .. tostring(d))
  equal(type(d) == "table" and d.title, "SubtitleDB")
end)

test("it stays inside the Lua VLC actually embeds", function()
  -- VLC is on 5.1: no goto, no integer division, no utf8 library. This is the
  -- kind of thing that works everywhere it is tested and fails on a user's box.
  local source = read_file(here .. "/../subtitledb.lua")
  for _, banned in ipairs({ "goto ", "//", "utf8%.", "<close>", "<const>" }) do
    local at = source:find(banned)
    if at and banned == "//" then
      -- A // inside a string or a URL is not integer division.
      at = nil
      for position in source:gmatch("()//") do
        local line = source:sub(source:sub(1, position):find("\n[^\n]*$") or 1, position + 20)
        if not line:find("http") and not line:find('"') then at = position end
      end
    end
    ok(at == nil, "5.4-only syntax in the extension: " .. banned)
  end
end)

print(string.format("%d checks, %d failures", checks, failures))
os.exit(failures == 0 and 0 or 1)
