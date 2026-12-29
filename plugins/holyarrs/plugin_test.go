package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

// The shared cases every port of the ranking rules answers the same way.
func TestSharedCases(t *testing.T) {
	raw, err := os.ReadFile("../shared/match-cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases struct {
		Similarity []struct {
			A, B     string
			Min, Max *float64
		}
		CarriesRelease []struct {
			Release, Title string
			EpisodeTitle   string `json:"episode_title"`
			Expect         bool
		} `json:"carries_release"`
		Ranking []struct {
			Why     string
			Options struct {
				Title, Release  string
				Season, Episode *int
				Languages       []string
				Formats         []string
				HearingImpaired *bool `json:"hearing_impaired"`
			}
			Subtitles   []sub
			Order       []int64  `json:"expect_order"`
			Unrender    *int     `json:"expect_unrenderable"`
			SameRelease *[]int64 `json:"expect_same_release"`
		} `json:"subtitle_ranking"`
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases.Similarity {
		got := similarity(c.A, c.B)
		if (c.Min != nil && got < *c.Min-1e-9) || (c.Max != nil && got > *c.Max+1e-9) {
			t.Errorf("similarity(%q, %q) = %v", c.A, c.B, got)
		}
	}
	for _, c := range cases.CarriesRelease {
		if got := carriesRelease(c.Release, c.Title, c.EpisodeTitle); got != c.Expect {
			t.Errorf("carriesRelease(%q) = %v", c.Release, got)
		}
	}
	for _, c := range cases.Ranking {
		o := c.Options
		ranked := rank(c.Subtitles, hint{title: o.Title, release: o.Release, season: o.Season, episode: o.Episode, hi: o.HearingImpaired}, o.Languages, o.Formats)
		var ids, same []int64
		for _, r := range ranked {
			ids = append(ids, r.sub.ID)
			if strings.Contains(r.reason, "same release") {
				same = append(same, r.sub.ID)
			}
		}
		if fmt.Sprint(ids) != fmt.Sprint(c.Order) {
			t.Errorf("%s: order %v, want %v", c.Why, ids, c.Order)
		}
		if c.Unrender != nil {
			n := 0
			for _, s := range c.Subtitles {
				if !contains(o.Formats, strings.ToLower(s.Format)) {
					n++
				}
			}
			if n != *c.Unrender {
				t.Errorf("%s: %d unrenderable, want %d", c.Why, n, *c.Unrender)
			}
		}
		if c.SameRelease != nil && fmt.Sprint(same) != fmt.Sprint(*c.SameRelease) {
			t.Errorf("%s: same release %v, want %v", c.Why, same, *c.SameRelease)
		}
	}
}

// fakeAPI answers like api.thesubtitledb.org and records what was asked.
type fakeAPI struct {
	*httptest.Server
	asked []string
	ua    []string
}

func row(id int64, lang, format string, cues int, release string, se ...int) map[string]any {
	r := map[string]any{"id": id, "language": lang, "format": format, "cues": cues, "release_name": release}
	if len(se) == 2 {
		r["season"], r["episode"] = se[0], se[1]
	}
	return r
}

func newFakeAPI(t *testing.T, routes map[string]any) *fakeAPI {
	f := &fakeAPI{}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.asked = append(f.asked, r.URL.Path+" "+r.URL.Query().Get("lang")+" "+r.URL.Query().Get("client"))
		f.ua = append(f.ua, r.UserAgent())
		if strings.HasPrefix(r.URL.Path, "/dl/") {
			if r.URL.Path == "/dl/page" {
				fmt.Fprint(w, "<!DOCTYPE html><html>sign in</html>")
				return
			}
			fmt.Fprint(w, "1\n00:00:01,000 --> 00:00:02,000\nHello\n")
			return
		}
		route, ok := routes[r.URL.Path]
		if !ok {
			w.WriteHeader(404)
			fmt.Fprint(w, `{"error":"no title"}`)
			return
		}
		b := route.(map[string]any)
		var items []map[string]any
		for _, it := range b["rows"].([]map[string]any) {
			if lang := r.URL.Query().Get("lang"); lang == "" || it["language"] == lang {
				it["download_url"] = f.URL + fmt.Sprintf("/dl/%d", it["id"])
				items = append(items, it)
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"title": b["title"], "subtitles": map[string]any{"items": items, "total": len(items)}})
	}))
	t.Cleanup(f.Close)
	return f
}

func TestAFilmIsFoundByItsTMDBIDInEachLanguage(t *testing.T) {
	f := newFakeAPI(t, map[string]any{
		"/v1/by-tmdb/movie/603": map[string]any{"title": map[string]any{"name": "The Matrix", "year": 1999}, "rows": []map[string]any{
			row(1, "en", "srt", 900, "The.Matrix.1999.720p.WEB-OTHER"),
			row(2, "en", "srt", 900, "The.Matrix.1999.1080p.BluRay.x264-GRP"),
			row(3, "en", "srt", 0, "The.Matrix.1999.1080p.BluRay.x264-GRP"),
			row(4, "en", "sub", 900, ""),
			row(5, "pb", "srt", 900, ""),
		}},
	})
	api := newAPI(f.URL)
	got, _, err := search(context.Background(), api, ask{Kind: "movie", Title: "The Matrix", Year: 1999, TMDB: "603",
		ReleaseName: "The.Matrix.1999.1080p.BluRay.x264-GRP", Languages: []string{"en", "pt-br", "zh-yue"}})
	if err != nil {
		t.Fatal(err)
	}
	var keys []string
	for _, o := range got {
		keys = append(keys, o.Language+" "+o.Key[strings.LastIndex(o.Key, "/")+1:])
	}
	// Same release first; no zero-line file, no format HolyArrs cannot save; pt-br asked as pb.
	if want := "[en 2 en 1 pt-br 5]"; fmt.Sprint(keys) != want {
		t.Fatalf("offers %v, want %s", keys, want)
	}
	for i, a := range f.asked {
		if !strings.HasSuffix(a, " holyarrs") || f.ua[i] != userAgent {
			t.Fatalf("request %q went with UA %q", a, f.ua[i])
		}
	}
	m, err := fetch(context.Background(), api, got[0].Key)
	if err != nil || m.Format != "srt" || !strings.Contains(string(m.Body), "Hello") {
		t.Fatalf("make: %v %+v", err, m)
	}
}

func TestAnEpisodeFallsToItsShowsIMDbIDAndDropsOtherEpisodes(t *testing.T) {
	f := newFakeAPI(t, map[string]any{
		"/v1/by-imdb/1234/season/1/episode/2": map[string]any{"title": map[string]any{"name": "Show"}, "rows": []map[string]any{
			row(7, "en", "srt", 400, "", 1, 3),
			row(8, "en", "srt", 400, "", 1, 2),
		}},
	})
	got, why, err := search(context.Background(), newAPI(f.URL), ask{Kind: "episode", Title: "Show", Season: 1, Episode: 2,
		TMDB: "99", IMDb: "tt1234", Languages: []string{"en"}})
	if err != nil || len(got) != 1 || !strings.HasSuffix(got[0].Key, "/dl/8") {
		t.Fatalf("%v %v %v", got, why, err)
	}
	if !strings.HasPrefix(f.asked[0], "/v1/by-tmdb/tv/99/season/1/episode/2 ") {
		t.Fatalf("asked %v", f.asked)
	}
}

func TestAFilmFoundByTitleFromAnotherYearIsNotOffered(t *testing.T) {
	f := newFakeAPI(t, map[string]any{
		"/v1/by-title": map[string]any{"title": map[string]any{"name": "Solaris", "year": 2002}, "rows": []map[string]any{row(9, "en", "srt", 900, "")}},
	})
	for year, want := range map[int]int{1972: 0, 2002: 1, 2003: 1} {
		got, _, err := search(context.Background(), newAPI(f.URL), ask{Kind: "movie", Title: "Solaris", Year: year, Languages: []string{"en"}})
		if err != nil || len(got) != want {
			t.Fatalf("year %d: %d offers, want %d (%v)", year, len(got), want, err)
		}
	}
}

func TestMakeRefusesKeysItDidNotMakeAndWebPages(t *testing.T) {
	f := newFakeAPI(t, nil)
	api := newAPI(f.URL)
	for _, key := range []string{"srt|https://example.com/x.srt", "exe|" + f.URL + "/dl/1", "srt|" + f.URL + "/dl/page", "nonsense"} {
		if _, err := fetch(context.Background(), api, key); err == nil {
			t.Errorf("%q was downloaded", key)
		}
	}
}

func TestOurHostsAreTheAPIAndItsFilesHost(t *testing.T) {
	api := newAPI(defaultAPI)
	for link, want := range map[string]bool{
		"https://api.thesubtitledb.org/v1/x":  true,
		"https://files.thesubtitledb.org/a/b": true,
		"http://files.thesubtitledb.org/a/b":  false,
		"https://thesubtitledb.org.evil.com/": false,
		"https://evilthesubtitledb.org/":      false,
	} {
		u, _ := http.NewRequest("GET", link, nil)
		if api.ours(u.URL) != want {
			t.Errorf("%s: want %v", link, want)
		}
	}
	mirror := newAPI("https://subs.example.co.uk")
	for link, want := range map[string]bool{
		"https://subs.example.co.uk/v1/x":     true,
		"https://other.co.uk/v1/x":            false,
		"https://files.thesubtitledb.org/a/b": false,
	} {
		u, _ := http.NewRequest("GET", link, nil)
		if mirror.ours(u.URL) != want {
			t.Errorf("mirror, %s: want %v", link, want)
		}
	}
}

// The whole round: HolyArrs hands a job over its hook and gets the answer back.
func TestServeAnswersAJobFromHolyArrs(t *testing.T) {
	f := newFakeAPI(t, map[string]any{
		"/v1/by-imdb/0133093": map[string]any{"title": map[string]any{"name": "The Matrix", "year": 1999}, "rows": []map[string]any{row(1, "en", "srt", 900, "")}},
	})
	answered := make(chan string, 1)
	sent := false
	ha := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer tok" || r.URL.Path != hookPath {
			w.WriteHeader(401)
			return
		}
		if r.Method == http.MethodPost {
			b, _ := io.ReadAll(r.Body)
			answered <- string(b)
			w.WriteHeader(204)
			return
		}
		if sent {
			time.Sleep(50 * time.Millisecond)
			w.WriteHeader(204)
			return
		}
		sent = true
		fmt.Fprint(w, `{"id":"j1","op":"search","payload":{"kind":"movie","title":"The Matrix","year":1999,"imdb":"tt0133093","languages":["en"],"file_id":5}}`)
	}))
	defer ha.Close()
	h, err := newHook(ha.URL, "tok")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { serve(ctx, h, newAPI(f.URL)); close(done) }()
	select {
	case got := <-answered:
		var a struct {
			Job  string
			Data []offer
		}
		if err := json.Unmarshal([]byte(got), &a); err != nil || a.Job != "j1" || len(a.Data) != 1 || a.Data[0].Language != "en" {
			t.Fatalf("answer %s", got)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no answer")
	}
	cancel()
	<-done
}

// Four Lions: a 31-line file named like the video outranked the full ones on its
// release name. It covers only the foreign dialogue, so it is never offered.
func TestAPartialSubtitleIsNotOffered(t *testing.T) {
	var subs []sub
	for i, cues := range []int{31, 1605, 1544, 1591, 36} {
		subs = append(subs, sub{ID: int64(i + 1), Language: "en", Format: "srt", Cues: cues,
			ReleaseName: map[bool]string{true: "Four Lions (2010)"}[cues < 100], DownloadURL: fmt.Sprintf("https://api.thesubtitledb.org/get/%d", i+1)})
	}
	got := pick(subs, ask{Kind: "movie", Title: "Four Lions", ReleaseName: "Four Lions (2010) [1080p]"}, []string{"en"}, []string{"en"})
	var ids []string
	for _, o := range got {
		ids = append(ids, o.Key[strings.LastIndex(o.Key, "/")+1:])
	}
	if want := "[2 3 4]"; fmt.Sprint(ids) != want {
		t.Fatalf("offered %v, want %s", ids, want)
	}
}
