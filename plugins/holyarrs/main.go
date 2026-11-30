// SubtitleDB for HolyArrs: a subtitle site HolyArrs searches like its own. It asks
// HolyArrs for subtitle jobs, answers each search from the SubtitleDB API and sends
// the file HolyArrs picks. It reads and writes nothing on disk.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"
)

// version is holyarrs-plugin.json's, sent in the User-Agent.
const version = "0.1.0"

const hookPath = "/api/v1/plugin-hooks/subtitles"

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	h, err := newHook(os.Getenv("HOLYARRS_PLUGIN_TARGET"), os.Getenv("HOLYARRS_PLUGIN_TOKEN"))
	if err != nil {
		log.Fatalf("%v: this runs inside HolyArrs", err)
	}
	log.Printf("SubtitleDB %s: answering subtitle searches", version)
	serve(ctx, h, newAPI(defaultAPI))
	log.Print("stopped")
}

// hook is HolyArrs's subtitles hook, reached with the plugin's own token.
type hook struct {
	base, token string
	http        *http.Client
}

// job is one piece of work: op "search" or "make", with its payload.
type job struct {
	ID      string          `json:"id"`
	Op      string          `json:"op"`
	Payload json.RawMessage `json:"payload"`
}

func newHook(target, token string) (*hook, error) {
	u, err := url.Parse(strings.TrimRight(target, "/"))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, fmt.Errorf("HOLYARRS_PLUGIN_TARGET %q is not an http address", target)
	}
	if token == "" {
		return nil, fmt.Errorf("HOLYARRS_PLUGIN_TOKEN is empty")
	}
	// HolyArrs is reached directly, never through the plugin's web proxy.
	return &hook{base: u.String(), token: token,
		http: &http.Client{Timeout: 40 * time.Second, Transport: &http.Transport{Proxy: nil}}}, nil
}

func (h *hook) do(ctx context.Context, method string, body []byte) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, h.base+hookPath, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+h.token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	return h.http.Do(req)
}

// next waits up to 25 seconds for a job; false when none came.
func (h *hook) next(ctx context.Context) (job, bool, error) {
	res, err := h.do(ctx, http.MethodGet, nil)
	if err != nil {
		return job{}, false, err
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	switch res.StatusCode {
	case http.StatusNoContent:
		return job{}, false, nil
	case http.StatusOK:
		var j job
		if err := json.Unmarshal(b, &j); err != nil || j.ID == "" {
			return job{}, false, fmt.Errorf("a job that cannot be read: %.200s", b)
		}
		return j, true, nil
	}
	return job{}, false, fmt.Errorf("HolyArrs answered %d: %.200s", res.StatusCode, b)
}

// answer sends data, or why the job failed when errMsg is set.
func (h *hook) answer(ctx context.Context, id string, data any, errMsg string) error {
	body := map[string]any{"job": id}
	if errMsg != "" {
		body["error"] = errMsg
	} else {
		body["data"] = data
	}
	b, err := json.Marshal(body)
	if err != nil {
		return err
	}
	res, err := h.do(ctx, http.MethodPost, b)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode/100 != 2 {
		msg, _ := io.ReadAll(io.LimitReader(res.Body, 300))
		return fmt.Errorf("HolyArrs refused the answer to job %s: %d %s", id, res.StatusCode, msg)
	}
	return nil
}

// Searches HolyArrs waits 30 seconds for; a make an hour, though ours take seconds.
const (
	searchTime = 25 * time.Second
	makeTime   = 2 * time.Minute
	atOnce     = 4
)

// serve polls for jobs until ctx ends and answers each in its own goroutine, so
// polling never stops: HolyArrs drops a site that has not asked in 90 seconds.
func serve(ctx context.Context, h *hook, api *apiClient) {
	slots := make(chan struct{}, atOnce)
	var wg sync.WaitGroup
	defer wg.Wait()
	wait := time.Second
	for ctx.Err() == nil {
		j, ok, err := h.next(ctx)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			log.Printf("asking HolyArrs for work: %v; again in %s", err, wait)
			sleep(ctx, wait)
			wait = min(wait*2, 30*time.Second)
			continue
		}
		wait = time.Second
		if !ok {
			continue
		}
		select {
		case slots <- struct{}{}:
		case <-ctx.Done():
			return
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() { <-slots }()
			data, errMsg := handle(ctx, api, j)
			if err := h.answer(context.WithoutCancel(ctx), j.ID, data, errMsg); err != nil {
				log.Print(err)
			}
		}()
	}
}

// handle answers one job.
func handle(ctx context.Context, api *apiClient, j job) (any, string) {
	switch j.Op {
	case "search":
		var a ask
		if err := json.Unmarshal(j.Payload, &a); err != nil {
			return nil, "a search that cannot be read"
		}
		ctx, cancel := context.WithTimeout(ctx, searchTime)
		defer cancel()
		offers, why, err := search(ctx, api, a)
		if err != nil {
			log.Printf("search %s: %v", a.label(), err)
			return nil, err.Error()
		}
		log.Printf("search %s: %d offered (%s)", a.label(), len(offers), why)
		return offers, ""
	case "make":
		var m makeAsk
		if err := json.Unmarshal(j.Payload, &m); err != nil {
			return nil, "a make that cannot be read"
		}
		ctx, cancel := context.WithTimeout(ctx, makeTime)
		defer cancel()
		made, err := fetch(ctx, api, m.Key)
		if err != nil {
			log.Printf("download for file %d: %v", m.FileID, err)
			return nil, err.Error()
		}
		return made, ""
	}
	return nil, "unknown op " + j.Op
}

func sleep(ctx context.Context, d time.Duration) {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-t.C:
	}
}
