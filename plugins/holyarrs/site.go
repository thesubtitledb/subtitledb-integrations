package main

import (
	"context"
	"errors"
	"fmt"
	"path"
	"sort"
	"strconv"
	"strings"
)

// ask is a search as HolyArrs sends it.
type ask struct {
	Kind        string   `json:"kind"` // movie or episode
	Title       string   `json:"title"`
	Year        int      `json:"year"`
	Season      int      `json:"season"`
	Episode     int      `json:"episode"`
	IMDb        string   `json:"imdb"`
	TMDB        string   `json:"tmdb"`
	ReleaseName string   `json:"release_name"`
	Languages   []string `json:"languages"`
	FileID      int64    `json:"file_id"`
	Path        string   `json:"path"`
}

func (a ask) label() string {
	if a.Kind == "episode" {
		return fmt.Sprintf("%q S%02dE%02d", a.Title, a.Season, a.Episode)
	}
	return fmt.Sprintf("%q (%d)", a.Title, a.Year)
}

// makeAsk is HolyArrs picking one of our offers.
type makeAsk struct {
	Key    string `json:"key"`
	FileID int64  `json:"file_id"`
}

// offer is one subtitle we can send. Key is "<format>|<download_url>".
type offer struct {
	Key             string `json:"key"`
	Language        string `json:"language"`
	HearingImpaired bool   `json:"hearing_impaired"`
	Format          string `json:"format"`
}

// made is the file itself; Body goes out as base64.
type made struct {
	Format string `json:"format"`
	Body   []byte `json:"body"`
}

const (
	maxOffers = 20
	perLang   = 5       // offers per language, fewer when many languages are asked
	maxBody   = 8 << 20 // HolyArrs's cap on a subtitle
)

// HolyArrs saves srt, vtt, ass and ssa. Other formats are never offered.
var saves = []string{"srt", "ass", "ssa", "vtt"}

// toAPI maps HolyArrs's language codes to the API's where they differ.
var toAPI = map[string]string{"pt-br": "pb", "zh-hant": "zt", "zh-hans": "zh", "es-419": "ea"}

// apiLang is the API's code for a HolyArrs code, or "" when the API has none.
func apiLang(code string) string {
	code = strings.ToLower(strings.TrimSpace(code))
	if c, ok := toAPI[code]; ok {
		return c
	}
	if len(code) == 2 {
		return code
	}
	return ""
}

// search walks the lookups strongest first, the same ladder as the other plugins:
// TMDB id, IMDb id, then the title. A 404 tries the next; any answer stops it.
func search(ctx context.Context, api *apiClient, a ask) ([]offer, string, error) {
	var langs, holy []string
	for _, l := range a.Languages {
		if c := apiLang(l); c != "" && !contains(langs, c) {
			langs, holy = append(langs, c), append(holy, l)
		}
	}
	if len(langs) == 0 {
		return []offer{}, "no language the index has", nil
	}
	episode := a.Kind == "episode"
	drill := ""
	if episode {
		drill = fmt.Sprintf("/season/%d/episode/%d", a.Season, a.Episode)
	}
	kind := "movie"
	if episode {
		kind = "tv"
	}
	type rung struct{ name, path, q string }
	var rungs []rung
	if id := digits(a.TMDB); id != "" {
		rungs = append(rungs, rung{"tmdb", "/v1/by-tmdb/" + kind + "/" + id + drill, ""})
	}
	if id := digits(strings.TrimPrefix(strings.ToLower(a.IMDb), "tt")); id != "" {
		rungs = append(rungs, rung{"imdb", "/v1/by-imdb/" + id + drill, ""})
	}
	if len(strings.TrimSpace(a.Title)) > 1 {
		rungs = append(rungs, rung{"title", "/v1/by-title" + drill, a.Title})
	}
	for _, r := range rungs {
		title, subs, err := api.pages(ctx, r.path, r.q, langs)
		var se *statusError
		if errors.As(err, &se) && se.fallthrough_() {
			continue
		}
		if err != nil {
			return nil, "", err
		}
		// The title lookup takes no year, so a film's name can answer with a remake.
		if r.name == "title" && !episode && a.Year > 0 && abs(title.Year-a.Year) > 1 {
			return []offer{}, fmt.Sprintf("by title: another film of that name, %q (%d)", title.Name, title.Year), nil
		}
		return pick(subs, a, langs, holy), fmt.Sprintf("by %s: %q, %d rows", r.name, title.Name, len(subs)), nil
	}
	return []offer{}, "not in the index", nil
}

// pick ranks the rows for this file and keeps the best few in each language.
func pick(subs []sub, a ask, langs, holy []string) []offer {
	release := a.ReleaseName
	if release == "" && a.Path != "" {
		release = strings.TrimSuffix(path.Base(a.Path), path.Ext(a.Path))
	}
	h := hint{title: a.Title, release: release}
	if a.Kind == "episode" {
		h.season, h.episode = &a.Season, &a.Episode
	}
	ranked := rank(subs, h, langs, saves)
	typical := typicalCues(ranked)
	each := max(1, min(perLang, maxOffers/len(langs)))
	count := map[string]int{}
	out := []offer{}
	for _, c := range ranked {
		s := c.sub
		i := indexOf(langs, s.Language)
		// A file with no lines would be saved as an empty track, and one with a
		// fraction of the usual lines covers only the foreign parts.
		if i < 0 || s.Cues <= 0 || s.Cues*partial < typical[s.Language] || count[s.Language] >= each || len(out) >= maxOffers {
			continue
		}
		key := strings.ToLower(s.Format) + "|" + s.DownloadURL
		if len(key) > 200 || s.DownloadURL == "" {
			continue
		}
		count[s.Language]++
		out = append(out, offer{Key: key, Language: holy[i], HearingImpaired: s.HearingImpaired, Format: strings.ToLower(s.Format)})
	}
	return out
}

// partial: a row with under a quarter of its language's median lines is partial.
const partial = 4

// typicalCues is the median line count per language, over languages with three
// rows or more; fewer rows say too little.
func typicalCues(ranked []candidate) map[string]int {
	by := map[string][]int{}
	for _, c := range ranked {
		if c.sub.Cues > 0 {
			by[c.sub.Language] = append(by[c.sub.Language], c.sub.Cues)
		}
	}
	out := map[string]int{}
	for lang, n := range by {
		if len(n) >= 3 {
			sort.Ints(n)
			out[lang] = n[len(n)/2]
		}
	}
	return out
}

// fetch downloads the subtitle an offer's key names.
func fetch(ctx context.Context, api *apiClient, key string) (made, error) {
	format, link, ok := strings.Cut(key, "|")
	if !ok || !contains(saves, format) {
		return made{}, errors.New("not a key this plugin made")
	}
	body, err := api.download(ctx, link)
	if err != nil {
		return made{}, err
	}
	if len(body) > maxBody {
		return made{}, fmt.Errorf("the subtitle is %d bytes, over HolyArrs's 8 MB", len(body))
	}
	return made{Format: format, Body: body}, nil
}

func digits(s string) string {
	s = strings.TrimSpace(s)
	if _, err := strconv.ParseUint(s, 10, 64); err != nil {
		return ""
	}
	return s
}

func contains(xs []string, x string) bool { return indexOf(xs, x) >= 0 }

func indexOf(xs []string, x string) int {
	for i, v := range xs {
		if v == x {
			return i
		}
	}
	return -1
}

func abs(n int) int {
	if n < 0 {
		return -n
	}
	return n
}
