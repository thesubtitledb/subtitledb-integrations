package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const defaultAPI = "https://api.thesubtitledb.org"

// userAgent names this plugin and its version, as every SubtitleDB plugin does.
var userAgent = "subtitledb-holyarrs/" + version + " (+https://thesubtitledb.org)"

const (
	page    = 100 // the most rows the API sends a request
	perRead = 500 // rows read per language: the one in sync can sit past the first page
	retries = 2
)

// apiClient is the SubtitleDB API. It sends nothing but lookups and downloads, and
// follows a redirect only to our own hosts.
type apiClient struct {
	base *url.URL
	http *http.Client
}

func newAPI(base string) *apiClient {
	u, err := url.Parse(strings.TrimRight(base, "/"))
	if err != nil {
		panic(err)
	}
	c := &apiClient{base: u}
	// The default transport takes HTTPS_PROXY, which HolyArrs sets to its proxy.
	c.http = &http.Client{Timeout: 20 * time.Second, CheckRedirect: func(r *http.Request, via []*http.Request) error {
		if len(via) >= 5 || !c.ours(r.URL) {
			return errors.New("redirected off SubtitleDB's hosts")
		}
		return nil
	}}
	return c
}

// ours is true for the API host and the files host it redirects to.
func (c *apiClient) ours(u *url.URL) bool {
	host, base := strings.ToLower(u.Hostname()), strings.ToLower(c.base.Hostname())
	if u.Scheme != c.base.Scheme || host == "" {
		return false
	}
	// A mirror has the one host its address names.
	return host == base || u.Scheme == "https" && inOurDomain(host) && inOurDomain(base)
}

func inOurDomain(host string) bool {
	return strings.HasSuffix("."+host, ".thesubtitledb.org")
}

type statusError struct {
	code int
	msg  string
}

func (e *statusError) Error() string { return fmt.Sprintf("SubtitleDB answered %d: %s", e.code, e.msg) }

// fallthrough_ is 404 and 400: this lookup does not apply, try the next.
func (e *statusError) fallthrough_() bool { return e.code == 404 || e.code == 400 }

type titleInfo struct {
	Name string `json:"name"`
	Year int    `json:"year"`
}

type sub struct {
	ID              int64  `json:"id"`
	Language        string `json:"language"`
	Format          string `json:"format"`
	ReleaseName     string `json:"release_name"`
	HearingImpaired bool   `json:"hearing_impaired"`
	Cues            int    `json:"cues"`
	Season          *int   `json:"season"`
	Episode         *int   `json:"episode"`
	DownloadURL     string `json:"download_url"`
}

type bundle struct {
	Title     titleInfo `json:"title"`
	Subtitles struct {
		Items []sub `json:"items"`
		Total int   `json:"total"`
	} `json:"subtitles"`
}

// pages reads up to perRead rows in each language, in the caller's order.
func (c *apiClient) pages(ctx context.Context, path, q string, langs []string) (titleInfo, []sub, error) {
	var title titleInfo
	seen := map[int64]bool{}
	var out []sub
	for _, lang := range langs {
		for read := 0; read < perRead; {
			v := url.Values{"limit": {strconv.Itoa(page)}, "lang": {lang}}
			if read > 0 {
				v.Set("offset", strconv.Itoa(read))
			}
			if q != "" {
				v.Set("q", q)
			}
			var b bundle
			if err := c.get(ctx, path, v, &b); err != nil {
				// Out of time with rows in hand: rank what came.
				if ctx.Err() != nil && len(out) > 0 {
					return title, out, nil
				}
				return title, nil, err
			}
			if title.Name == "" {
				title = b.Title
			}
			fresh := 0
			for _, s := range b.Subtitles.Items {
				if !seen[s.ID] {
					seen[s.ID] = true
					out = append(out, s)
					fresh++
				}
			}
			read += len(b.Subtitles.Items)
			if fresh == 0 || read >= b.Subtitles.Total {
				break
			}
		}
	}
	return title, out, nil
}

// get fetches one JSON answer, retrying 5xx, 429 and broken connections twice.
func (c *apiClient) get(ctx context.Context, path string, v url.Values, out any) error {
	v.Set("client", "holyarrs")
	link := c.base.String() + path + "?" + v.Encode()
	var last error
	for try := 0; try <= retries; try++ {
		if try > 0 {
			sleep(ctx, time.Duration(rand.Float64()*float64(300*time.Millisecond<<try)))
		}
		body, code, err := c.request(ctx, link, "application/json")
		if err != nil {
			if ctx.Err() != nil {
				return err
			}
			last = err
			continue
		}
		if code != http.StatusOK {
			var e struct{ Message, Error string }
			_ = json.Unmarshal(body, &e)
			last = &statusError{code, strings.TrimSpace(e.Message + e.Error)}
			if code < 500 && code != http.StatusTooManyRequests {
				return last
			}
			continue
		}
		if err := json.Unmarshal(body, out); err != nil {
			return errors.New("SubtitleDB sent an answer that cannot be read")
		}
		return nil
	}
	return last
}

// download fetches a subtitle from a download_url the API gave.
func (c *apiClient) download(ctx context.Context, link string) ([]byte, error) {
	u, err := url.Parse(link)
	if err != nil || !c.ours(u) {
		return nil, fmt.Errorf("refusing to download from %q", link)
	}
	q := u.Query()
	q.Set("client", "holyarrs")
	u.RawQuery = q.Encode()
	body, code, err := c.request(ctx, u.String(), "*/*")
	if err != nil {
		return nil, err
	}
	if code != http.StatusOK {
		return nil, &statusError{code, "download"}
	}
	// A captive portal or an error page can answer 200 too.
	head := bytes.ToLower(bytes.TrimSpace(body[:min(len(body), 64)]))
	if len(head) == 0 || bytes.HasPrefix(head, []byte("<!doctype html")) || bytes.HasPrefix(head, []byte("<html")) {
		return nil, errors.New("SubtitleDB sent a web page or nothing, not a subtitle")
	}
	return body, nil
}

func (c *apiClient) request(ctx context.Context, link, accept string) ([]byte, int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, link, nil)
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("Accept", accept)
	res, err := c.http.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, maxBody+1))
	return body, res.StatusCode, err
}
