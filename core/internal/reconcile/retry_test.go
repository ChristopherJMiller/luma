package reconcile

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// These tests replace the package-level sleep, so none is parallel.

// flakyAdmin answers with statuses in order, the last repeating. A 200 is
// served by fakeAdmin, so it needs the fake key; any other status echoes the
// key in its body, which must never reach an error.
type flakyAdmin struct {
	fakeAdmin
	statuses []int
	retry    string
	n        int
}

func (f *flakyAdmin) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	st := f.statuses[min(f.n, len(f.statuses)-1)]
	f.n++
	f.mu.Unlock()
	if st != http.StatusOK {
		if f.retry != "" {
			w.Header().Set("Retry-After", f.retry)
		}
		http.Error(w, "busy; your key was "+r.Header.Get("x-api-key"), st)
		return
	}
	f.fakeAdmin.ServeHTTP(w, r)
}

func (f *flakyAdmin) requests() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.n
}

// adminWith serves f and records every wait instead of sleeping.
func adminWith(t *testing.T, f *flakyAdmin) (*AdminClient, *[]time.Duration) {
	t.Helper()
	waits := &[]time.Duration{}
	old := sleep
	sleep = func(_ context.Context, d time.Duration) error { *waits = append(*waits, d); return nil }
	t.Cleanup(func() { sleep = old })
	f.t = t
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	return &AdminClient{BaseURL: srv.URL, KeyFile: keyFile(t, fakeKey), HTTP: srv.Client()}, waits
}

func TestAdminAPIRetries(t *testing.T) {
	names := []string{"luma-gateway-ci"}
	t.Run("a 429 waits for a longer Retry-After", func(t *testing.T) {
		f := &flakyAdmin{statuses: []int{429, 200}, retry: "3"}
		c, waits := adminWith(t, f)
		ids, err := c.KeyIDs(bg, names)
		if err != nil || ids["luma-gateway-ci"] != "apikey_01GatewayCi" || f.requests() != 2 {
			t.Fatalf("ids=%v err=%v requests=%d", ids, err, f.requests())
		}
		if len(*waits) != 1 || (*waits)[0] != 3*time.Second {
			t.Errorf("waits = %v, want [3s]", *waits)
		}
	})
	t.Run("a 529 then a 500 back off 1 s then 2 s", func(t *testing.T) {
		f := &flakyAdmin{statuses: []int{529, 500, 200}}
		c, waits := adminWith(t, f)
		if _, err := c.KeyIDs(bg, names); err != nil || f.requests() != 3 {
			t.Fatalf("err=%v requests=%d", err, f.requests())
		}
		if len(*waits) != 2 || (*waits)[0] != time.Second || (*waits)[1] != 2*time.Second {
			t.Errorf("waits = %v, want [1s 2s]", *waits)
		}
	})
	t.Run("a Retry-After past the cap waits 60 s", func(t *testing.T) {
		f := &flakyAdmin{statuses: []int{429, 200}, retry: "3600"}
		c, waits := adminWith(t, f)
		if _, err := c.KeyIDs(bg, names); err != nil {
			t.Fatal(err)
		}
		if len(*waits) != 1 || (*waits)[0] != 60*time.Second {
			t.Errorf("waits = %v, want [1m0s]", *waits)
		}
	})
	t.Run("six 429s fail after five retries", func(t *testing.T) {
		f := &flakyAdmin{statuses: []int{429}}
		c, waits := adminWith(t, f)
		_, err := c.KeyIDs(bg, names)
		if err == nil || !strings.Contains(err.Error(), "HTTP 429") || f.requests() != 6 {
			t.Fatalf("err=%v requests=%d, want HTTP 429 after 6", err, f.requests())
		}
		if strings.Contains(err.Error(), "sk-ant") {
			t.Errorf("error leaks the key: %v", err)
		}
		want := []time.Duration{1, 2, 4, 8, 16}
		if len(*waits) != len(want) {
			t.Fatalf("waits = %v, want 1s 2s 4s 8s 16s", *waits)
		}
		for i, w := range want {
			if (*waits)[i] != w*time.Second {
				t.Fatalf("waits = %v, want 1s 2s 4s 8s 16s", *waits)
			}
		}
	})
	t.Run("a 401 fails at once", func(t *testing.T) {
		f := &flakyAdmin{statuses: []int{401}}
		c, waits := adminWith(t, f)
		_, err := c.KeyIDs(bg, names)
		if err == nil || !strings.Contains(err.Error(), "HTTP 401") || f.requests() != 1 || len(*waits) != 0 {
			t.Fatalf("err=%v requests=%d waits=%v", err, f.requests(), *waits)
		}
		if strings.Contains(err.Error(), "sk-ant") {
			t.Errorf("error leaks the key: %v", err)
		}
	})
	t.Run("a cancelled wait ends the retries", func(t *testing.T) {
		f := &flakyAdmin{statuses: []int{503}}
		c, _ := adminWith(t, f)
		sleep = func(context.Context, time.Duration) error { return context.Canceled }
		_, err := c.KeyIDs(bg, names)
		if !errors.Is(err, context.Canceled) || f.requests() != 1 {
			t.Fatalf("err=%v requests=%d, want context.Canceled after 1", err, f.requests())
		}
	})
}

// Go copies custom headers such as x-api-key onto a redirect, so following
// one would hand the Admin key to wherever it points.
func TestAdminRedirectNotFollowed(t *testing.T) {
	var mu sync.Mutex
	hits := 0
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		mu.Lock()
		hits++
		mu.Unlock()
		_, _ = w.Write([]byte(`{"data":[{"id":"apikey_1","name":"luma-gateway-ci","status":"active"}],"has_more":false}`))
	}))
	t.Cleanup(target.Close)
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL+r.URL.RequestURI(), http.StatusFound)
	}))
	t.Cleanup(origin.Close)
	hc := origin.Client()
	c := &AdminClient{BaseURL: origin.URL, KeyFile: keyFile(t, fakeKey), HTTP: hc}
	_, err := c.KeyIDs(bg, []string{"luma-gateway-ci"})
	if err == nil || !strings.Contains(err.Error(), "HTTP 302") {
		t.Fatalf("err = %v, want HTTP 302", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if hits != 0 {
		t.Errorf("the redirect target got %d requests", hits)
	}
	if hc.CheckRedirect != nil {
		t.Error("the caller's http.Client was changed")
	}
}

func TestCostAmountsRejected(t *testing.T) {
	for _, tc := range []struct{ amount, want string }{
		{"NaN", "NaN or infinite"},
		{"Inf", "NaN or infinite"},
		{"-Inf", "NaN or infinite"},
		{"-0.5", "negative amount"},
		{"1e999", "unreadable amount"}, // out of range for a float64
		{"12 cents", "unreadable amount"},
	} {
		t.Run(tc.amount, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				_, _ = w.Write([]byte(`{"data":[{"starting_at":"2026-10-14T00:00:00Z","group":{"api_key_id":"apikey_c"},"cost":{"currency":"USD","amount":"` + tc.amount +
					`"}}],"data_refreshed_at":"2026-10-15T04:00:00Z","has_more":false,"next_page":null}`))
			}))
			defer srv.Close()
			c := &AdminClient{BaseURL: srv.URL, KeyFile: keyFile(t, fakeKey), HTTP: srv.Client()}
			_, err := c.DailyCost(bg, time.Date(2026, 10, 14, 0, 0, 0, 0, time.UTC), map[string]string{"luma-gateway-ci": "apikey_c"})
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want one containing %q", err, tc.want)
			}
		})
	}
}

func TestParseRetryAfter(t *testing.T) {
	for in, want := range map[string]time.Duration{
		"":                              0,
		"soon":                          0,
		"0":                             0,
		"-5":                            0,
		" 7 ":                           7 * time.Second,
		"59":                            59 * time.Second,
		"60":                            60 * time.Second,
		"61":                            60 * time.Second,
		"99999999999999999999":          60 * time.Second,
		"-99999999999999999999":         0,
		"Wed, 21 Oct 2026 07:28:00 GMT": 0, // HTTP-date form: the backoff applies
	} {
		if got := parseRetryAfter(in); got != want {
			t.Errorf("parseRetryAfter(%q) = %v, want %v", in, got, want)
		}
	}
}

func TestRunBoundedByTimeout(t *testing.T) {
	var deadline time.Time
	var ok bool
	old := sleep
	sleep = func(ctx context.Context, _ time.Duration) error { deadline, ok = ctx.Deadline(); return nil }
	t.Cleanup(func() { sleep = old })
	core := httptest.NewServer(&fakeCore{statuses: []int{503, 200}})
	t.Cleanup(core.Close)
	c, _ := newAdmin(t)
	start := time.Now()
	err := Run(bg, c, core.Client(), core.URL, keyFile(t, "tok-1"), time.Date(2026, 10, 14, 0, 0, 0, 0, time.UTC),
		targets)
	end := time.Now()
	if err != nil {
		t.Fatal(err)
	}
	if !ok {
		t.Fatal("the run's context has no deadline")
	}
	// Run sets its deadline 10 min after it starts: between these two.
	if deadline.Before(start.Add(10*time.Minute)) || deadline.After(end.Add(10*time.Minute)) {
		t.Errorf("deadline is %v after the start, want 10 min", deadline.Sub(start))
	}
}
