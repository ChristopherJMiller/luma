// Package reconcile compares Anthropic's daily cost of the gateway's API keys
// with the ledger (P22, Task 14b). The client and Run are the usage-reconcile
// subcommand, the only process that holds the Admin key; Handler and
// InitGauges are Core's side of C10.
package reconcile

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	anthropicVersion = "2026-10-21"
	// analyticsBeta is the Usage and Cost Analytics API's beta; sent on the
	// cost endpoint only.
	analyticsBeta    = "analytics-usage-cost-2026-08-24"
	apiKeysPath      = "/v1/organizations/api_keys"
	costPath         = "/v1/organizations/analytics/cost"
	maxPages         = 100 // a guard against a server that never stops paging
	maxRestarts      = 2   // a cost cursor that expires (410) restarts paging
	maxResponseBytes = 8 << 20
)

// AdminClient reads the Admin API. The key is read from KeyFile on every
// call, sent only as x-api-key, and never logged or put in an error.
type AdminClient struct {
	BaseURL string
	KeyFile string
	HTTP    *http.Client
}

// statusError is a non-200 answer. It carries the status only: an Admin API
// error body is never echoed.
type statusError struct {
	path   string
	status int
}

func (e *statusError) Error() string { return fmt.Sprintf("GET %s: HTTP %d", e.path, e.status) }

func (c *AdminClient) key() (string, error) {
	b, err := os.ReadFile(c.KeyFile)
	if err != nil {
		return "", errors.New("admin key file unreadable")
	}
	k := strings.TrimSpace(string(b))
	if k == "" {
		return "", errors.New("admin key file is empty")
	}
	return k, nil
}

// retryable is an Admin API status worth another try: rate limited, a server
// error, or overloaded (529).
func retryable(status int) bool { return status == 429 || status == 529 || status >= 500 }

// get fetches one page of path with q and decodes it into out, retrying a
// 429, 5xx or 529 with the same backoff as Core's 503 (1 s doubling, or a
// longer retry-after, five retries). Any other non-200 is a *statusError.
func (c *AdminClient) get(ctx context.Context, path string, q url.Values, out any) error {
	backoff := firstBackoff
	for attempt := 0; ; attempt++ {
		status, ra, err := c.getOnce(ctx, path, q, out)
		if err != nil {
			return err
		}
		if status == http.StatusOK {
			return nil
		}
		if !retryable(status) || attempt >= retries {
			return &statusError{path: path, status: status}
		}
		wait := max(backoff, ra)
		slog.Warn("reconcile: Admin API asked for a retry", "path", path, "status", status, "wait", wait.String())
		if err := sleep(ctx, wait); err != nil {
			return err
		}
		backoff *= 2
	}
}

// getOnce is one request. Redirects are never followed (Go would forward
// x-api-key); a non-200 status is returned with its retry-after, not an error.
func (c *AdminClient) getOnce(ctx context.Context, path string, q url.Values, out any) (int, time.Duration, error) {
	key, err := c.key()
	if err != nil {
		return 0, 0, err
	}
	u := strings.TrimRight(c.BaseURL, "/") + path + "?" + q.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return 0, 0, errors.New("bad admin API URL")
	}
	req.Header.Set("x-api-key", key)
	req.Header.Set("anthropic-version", anthropicVersion)
	if path == costPath {
		req.Header.Set("anthropic-beta", analyticsBeta)
	}
	req.Header.Set("User-Agent", "luma-usage-reconcile")
	hc := http.DefaultClient
	if c.HTTP != nil {
		hc = c.HTTP
	}
	noRedirect := *hc // a copy: the caller's client is left alone
	noRedirect.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	resp, err := noRedirect.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return 0, 0, ctx.Err()
		}
		return 0, 0, fmt.Errorf("GET %s failed: transport error", path) // url.Error text is dropped on purpose
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4<<10))
		return resp.StatusCode, parseRetryAfter(resp.Header.Get("Retry-After")), nil
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxResponseBytes)).Decode(out); err != nil {
		return 0, 0, fmt.Errorf("GET %s: unreadable response", path)
	}
	return http.StatusOK, 0, nil
}

// KeyIDs maps each of names, the Console names of the gateway's API keys, to
// the key's id (apikey_...). Only active keys count. A name no active key has,
// or one that two active keys share, is an error: a silent zero would read as
// "no spend", and a wrong key would compare someone else's spend.
func (c *AdminClient) KeyIDs(ctx context.Context, names []string) (map[string]string, error) {
	want := map[string]bool{}
	for _, n := range names {
		want[n] = true
	}
	ids := map[string]string{}
	after := ""
	for page := 0; ; page++ {
		if page >= maxPages {
			return nil, errors.New("api keys: too many pages")
		}
		q := url.Values{"limit": {"1000"}, "status": {"active"}}
		if after != "" {
			q.Set("after_id", after)
		}
		var body struct {
			Data []struct {
				ID     string `json:"id"`
				Name   string `json:"name"`
				Status string `json:"status"`
			} `json:"data"`
			HasMore bool   `json:"has_more"`
			LastID  string `json:"last_id"`
		}
		if err := c.get(ctx, apiKeysPath, q, &body); err != nil {
			return nil, err
		}
		for _, k := range body.Data {
			if !want[k.Name] || k.Status != "active" {
				continue
			}
			if ids[k.Name] != "" && ids[k.Name] != k.ID {
				return nil, fmt.Errorf("two active API keys are named %q: rename one in the Console", k.Name)
			}
			ids[k.Name] = k.ID
		}
		if !body.HasMore {
			break
		}
		if body.LastID == "" || body.LastID == after {
			return nil, errors.New("api keys: paging did not advance")
		}
		after = body.LastID
	}
	for _, n := range names {
		if ids[n] == "" {
			return nil, fmt.Errorf("no active API key is named %q in the organization", n)
		}
	}
	return ids, nil
}

// DailyCost returns the cost in USD of the UTC day for each key name in ids
// (name -> key id), from the Usage and Cost Analytics API grouped by
// api_key_id. Amounts are decimal strings in cents; they are summed and
// divided by 100. A key with no row that day costs 0. The day must be
// complete: a response whose data_refreshed_at is null or earlier than the
// day's end is an error, not a low figure. An expired cursor (410) restarts
// paging from the first page.
func (c *AdminClient) DailyCost(ctx context.Context, day time.Time, ids map[string]string) (map[string]float64, error) {
	for restart := 0; ; restart++ {
		out, err := c.dailyCost(ctx, day, ids)
		var se *statusError
		if errors.As(err, &se) && se.status == http.StatusGone && restart < maxRestarts {
			slog.Warn("reconcile: the cost cursor expired, restarting from the first page")
			continue
		}
		return out, err
	}
}

func (c *AdminClient) dailyCost(ctx context.Context, day time.Time, ids map[string]string) (map[string]float64, error) {
	start := time.Date(day.Year(), day.Month(), day.Day(), 0, 0, 0, 0, time.UTC)
	end := start.AddDate(0, 0, 1)
	byID := map[string]string{}
	cents := map[string]float64{}
	keyIDs := make([]string, 0, len(ids))
	for name, id := range ids {
		byID[id] = name
		cents[name] = 0
		keyIDs = append(keyIDs, id)
	}
	sort.Strings(keyIDs)
	pageTok := ""
	for page := 0; ; page++ {
		if page >= maxPages {
			return nil, errors.New("cost: too many pages")
		}
		q := url.Values{
			"starting_at":       {start.Format(time.RFC3339)},
			"ending_at":         {end.Format(time.RFC3339)},
			"time_bucket_width": {"1d"},
			"group_by[]":        {"api_key_id"},
			"api_key_ids[]":     keyIDs,
			"limit":             {"1000"},
		}
		if pageTok != "" {
			q.Set("page", pageTok)
		}
		var body struct {
			Data []struct {
				StartingAt string `json:"starting_at"`
				Group      struct {
					APIKeyID *string `json:"api_key_id"`
				} `json:"group"`
				Cost struct {
					Currency string `json:"currency"`
					Amount   string `json:"amount"`
				} `json:"cost"`
			} `json:"data"`
			DataRefreshedAt *string `json:"data_refreshed_at"`
			HasMore         bool    `json:"has_more"`
			NextPage        *string `json:"next_page"`
		}
		if err := c.get(ctx, costPath, q, &body); err != nil {
			return nil, err
		}
		if err := complete(body.DataRefreshedAt, start, end); err != nil {
			return nil, err
		}
		for _, r := range body.Data {
			if r.Group.APIKeyID == nil {
				continue
			}
			name, ok := byID[*r.Group.APIKeyID]
			if !ok {
				continue
			}
			if b, err := time.Parse(time.RFC3339, r.StartingAt); err != nil || !b.Equal(start) {
				return nil, errors.New("cost: a row outside the requested day")
			}
			if r.Cost.Currency != "USD" {
				return nil, fmt.Errorf("cost: unexpected currency %q", r.Cost.Currency)
			}
			v, err := strconv.ParseFloat(r.Cost.Amount, 64)
			if err != nil {
				return nil, errors.New("cost: unreadable amount")
			}
			if math.IsNaN(v) || math.IsInf(v, 0) {
				return nil, errors.New("cost: amount is NaN or infinite")
			}
			if v < 0 {
				return nil, errors.New("cost: negative amount")
			}
			cents[name] += v
		}
		if !body.HasMore {
			break
		}
		if body.NextPage == nil || *body.NextPage == "" || *body.NextPage == pageTok {
			return nil, errors.New("cost: paging did not advance")
		}
		pageTok = *body.NextPage
	}
	out := make(map[string]float64, len(cents))
	for n, c := range cents {
		out[n] = c / 100
	}
	return out, nil
}

// complete checks that the export a response was served from covers the whole
// day: data beyond data_refreshed_at is incomplete, and null means no export
// covers any of it yet.
func complete(refreshed *string, start, end time.Time) error {
	day := start.Format(dayLayout)
	if refreshed == nil {
		return fmt.Errorf("cost: no data for %s has landed yet; re-run later", day)
	}
	t, err := time.Parse(time.RFC3339, *refreshed)
	if err != nil {
		return errors.New("cost: unreadable data_refreshed_at")
	}
	if t.Before(end) {
		return fmt.Errorf("cost: data for %s is complete only to %s; re-run later", day, t.UTC().Format(time.RFC3339))
	}
	return nil
}
