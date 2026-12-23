package main

// Which subtitle is the right one. The rules are plugins/python/subtitledb/match.py's,
// and plugins/shared/match-cases.json holds the cases every port is checked against.

import (
	"regexp"
	"sort"
	"strings"
	"unicode"

	"golang.org/x/text/unicode/norm"
)

// exactRelease is how close two release names are before they are the same encode.
const exactRelease = 0.95

var (
	nonAlnum = regexp.MustCompile(`[^a-z0-9]+`)
	// A year, or an episode marker: S01, S01E02, S01E02E03, E02, 1x02.
	marker = regexp.MustCompile(`^((19|20)\d\d|s\d+(e\d+)*|e\d+|\d+x\d+)$`)
	// Says nothing about the encode: a bare number or a library id tag.
	noise = regexp.MustCompile(`^(\d+|tt\d+|(imdb|tmdb|tvdb)(id)?)$`)
)

// normalise folds case, accents and punctuation.
func normalise(s string) string {
	var b strings.Builder
	for _, r := range norm.NFKD.String(strings.ToLower(s)) {
		if !unicode.Is(unicode.Mn, r) {
			b.WriteRune(r)
		}
	}
	return strings.TrimSpace(nonAlnum.ReplaceAllString(b.String(), " "))
}

// similarity is the Dice coefficient over bigrams.
func similarity(a, b string) float64 {
	x, y := normalise(a), normalise(b)
	if x == "" || y == "" {
		return 0
	}
	if x == y {
		return 1
	}
	grams := func(s string) map[string]int {
		m := map[string]int{}
		for i := 0; i+1 < len(s); i++ {
			m[s[i:i+2]]++
		}
		return m
	}
	ga, gb := grams(x), grams(y)
	total, overlap := 0, 0
	for _, n := range ga {
		total += n
	}
	for g, n := range gb {
		total += n
		overlap += min(n, ga[g])
	}
	if total == 0 {
		return 0
	}
	return 2 * float64(overlap) / float64(total)
}

// carriesRelease is whether a file name says anything about the encode beyond the
// title, year and episode.
func carriesRelease(release, title, episodeTitle string) bool {
	skip := map[string]bool{}
	for _, w := range strings.Fields(normalise(title) + " " + normalise(episodeTitle)) {
		skip[w] = true
	}
	var words []string
	for _, w := range strings.Fields(normalise(release)) {
		if !skip[w] {
			words = append(words, w)
		}
	}
	for i, w := range words {
		if marker.MatchString(w) {
			words = words[i+1:]
			break
		}
	}
	for _, w := range words {
		if !marker.MatchString(w) && !noise.MatchString(w) {
			return true
		}
	}
	return false
}

// hint is what HolyArrs knows about the file.
type hint struct {
	title, release  string
	season, episode *int
	// hi prefers (true) or avoids (false) hearing impaired; nil, as HolyArrs sends, for neither.
	hi *bool
}

type candidate struct {
	sub    sub
	score  float64
	reason string
}

// wrongEpisode: a row for another episode is the wrong file, not a worse match.
func wrongEpisode(s sub, h hint) bool {
	if h.season == nil || h.episode == nil || s.Season == nil || s.Episode == nil {
		return false
	}
	return *s.Season != *h.season || *s.Episode != *h.episode
}

func score(s sub, h hint, langs []string) (float64, string) {
	var reasons []string
	total := 0.0
	if len(langs) > 0 {
		if i := indexOf(langs, s.Language); i >= 0 {
			total += 100 - float64(i)*20
			reasons = append(reasons, "preferred language "+s.Language)
		} else {
			total -= 50
		}
	}
	if h.hi != nil {
		if s.HearingImpaired == *h.hi {
			total += 15
			reasons = append(reasons, "hearing impaired as asked")
		} else {
			total -= 15
		}
	}
	release := strings.TrimSpace(s.ReleaseName)
	if release != "" && h.release != "" && carriesRelease(h.release, h.title, "") {
		if sim := similarity(release, h.release); sim >= exactRelease {
			total += 60
			reasons = append(reasons, "same release")
		} else if sim > 0.5 {
			total += sim * 30
			reasons = append(reasons, "release name is close")
		}
	}
	if h.season != nil && s.Season != nil && !wrongEpisode(s, h) {
		total += 20
		reasons = append(reasons, "same episode")
	}
	if s.Cues == 0 {
		total -= 500
		reasons = append(reasons, "no cues")
	}
	return total, strings.Join(reasons, ", ")
}

// partial: a row with under a quarter of its language's median lines covers only the
// foreign parts.
const partial = 4

// typicalCues is the median line count per language, over languages with three
// rows or more; fewer rows say too little.
func typicalCues(subs []sub) map[string]int {
	by := map[string][]int{}
	for _, s := range subs {
		if s.Cues > 0 {
			by[s.Language] = append(by[s.Language], s.Cues)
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

// rank drops formats HolyArrs cannot save, other episodes' rows and partial files,
// then orders the rest best first; the id breaks ties so one query always answers the
// same.
func rank(subs []sub, h hint, langs, formats []string) []candidate {
	var usable []sub
	for _, s := range subs {
		if contains(formats, strings.ToLower(s.Format)) && !wrongEpisode(s, h) {
			usable = append(usable, s)
		}
	}
	typical := typicalCues(usable)
	var out []candidate
	for _, s := range usable {
		if s.Cues > 0 && s.Cues*partial < typical[s.Language] {
			continue
		}
		sc, why := score(s, h, langs)
		out = append(out, candidate{s, sc, why})
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].score != out[j].score {
			return out[i].score > out[j].score
		}
		return out[i].sub.ID < out[j].sub.ID
	})
	return out
}
