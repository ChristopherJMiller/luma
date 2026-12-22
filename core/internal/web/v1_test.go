package web_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ChristopherJMiller/luma/core/internal/agents"
	"github.com/ChristopherJMiller/luma/core/internal/auth"
	"github.com/ChristopherJMiller/luma/core/internal/protocol"
	"github.com/ChristopherJMiller/luma/core/internal/store"
	"github.com/ChristopherJMiller/luma/core/internal/store/storetest"
	"github.com/ChristopherJMiller/luma/core/internal/web"
)

const v1Registry = `people:
  pers-chris:
    display_name: Synthetic Chris
    tier: admin
    emails:
      mock: [chris@example.test]
  pers-erin:
    display_name: Synthetic Erin
    tier: family
    emails:
      mock: [erin@example.test]
`

var emails = map[string]string{"pers-chris": "chris@example.test", "pers-erin": "erin@example.test"}

type fakeBudget struct{ now atomic.Pointer[time.Time] }

func (b *fakeBudget) Status(_ context.Context, now time.Time) protocol.BudgetStatus {
	b.now.Store(&now)
	return protocol.BudgetStatus{SpentUSD: 12.5, CapUSD: 200, Ratio: 0.0625,
		ResetsAt: time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)}
}

type fakeMaintenance struct{ on atomic.Bool }

func (m *fakeMaintenance) Enabled() bool { return m.on.Load() }

type v1Server struct {
	t      *testing.T
	st     *store.Store
	url    string
	budget *fakeBudget
	maint  *fakeMaintenance
}

var clockNow = time.Date(2026, 12, 22, 18, 30, 0, 0, time.UTC)

func newV1(t *testing.T) *v1Server {
	t.Helper()
	s := &v1Server{t: t, st: storetest.New(t), budget: &fakeBudget{}, maint: &fakeMaintenance{}}
	srv := httptest.NewUnstartedServer(nil)
	s.url = "http://" + srv.Listener.Addr().String()
	regPath := filepath.Join(t.TempDir(), "registry.yaml")
	if err := os.WriteFile(regPath, []byte(v1Registry), 0o600); err != nil {
		t.Fatal(err)
	}
	reg, err := auth.LoadRegistry(regPath)
	if err != nil {
		t.Fatal(err)
	}
	bff, err := auth.NewBFF(t.Context(), auth.BFFConfig{
		PublicURL: s.url, Issuer: "http://127.0.0.1:9/dex", ClientID: "luma", ClientSecret: "synthetic-secret",
		SigningKey: bytes.Repeat([]byte{0x5a}, 32), AllowedOrigins: []string{s.url},
	}, s.st, reg)
	if err != nil {
		t.Fatal(err)
	}
	cat, err := agents.LoadCatalog("../../../agents")
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	web.V1Routes(mux, bff.RequirePerson, web.V1Deps{
		Budget: s.budget, Maintenance: s.maint, Agents: agents.NewLive(cat),
		Clock: func() time.Time { return clockNow },
	})
	srv.Config.Handler = mux
	srv.Start()
	t.Cleanup(srv.Close)
	return s
}

// cookie stores a web session for person, as a sign-in would.
func (s *v1Server) cookie(person string) *http.Cookie {
	s.t.Helper()
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		s.t.Fatal(err)
	}
	sum := sha256.Sum256(raw)
	if err := s.st.CreateWebSession(context.Background(), store.WebSession{
		IDHash: sum[:], PersonID: person, ConnectorID: "mock", Email: emails[person], ExpiresAt: time.Now().Add(time.Hour),
	}); err != nil {
		s.t.Fatal(err)
	}
	return &http.Cookie{Name: "luma_dev", Value: base64.RawURLEncoding.EncodeToString(raw)}
}

func (s *v1Server) get(path string, c *http.Cookie) (int, string) {
	s.t.Helper()
	req, err := http.NewRequest(http.MethodGet, s.url+path, nil)
	if err != nil {
		s.t.Fatal(err)
	}
	if c != nil {
		req.AddCookie(c)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		s.t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, strings.TrimSpace(string(b))
}

func TestMeReturnsPersonBudgetMaintenance(t *testing.T) {
	s := newV1(t)
	erin := s.cookie("pers-erin")
	budget := `"budget":{"spent_usd":12.5,"cap_usd":200,"ratio":0.0625,"warn":false,"exhausted":false,"resets_at":"2027-01-01T00:00:00Z"}`
	for _, on := range []bool{false, true} {
		s.maint.on.Store(on)
		status, body := s.get("/v1/me", erin)
		maint := "false"
		if on {
			maint = "true"
		}
		want := `{"person":{"id":"pers-erin","display_name":"Synthetic Erin","tier":"family"},` + budget + `,"maintenance":` + maint + `}`
		if status != http.StatusOK || body != want {
			t.Errorf("maintenance %v: %d %s\nwant 200 %s", on, status, body, want)
		}
	}
	if got := s.budget.now.Load(); got == nil || !got.Equal(clockNow) {
		t.Errorf("budget read at %v, want the clock's %v", got, clockNow)
	}
	if status, _ := s.get("/v1/me", nil); status != http.StatusUnauthorized {
		t.Errorf("no cookie: %d, want 401", status)
	}
}

func TestAgentsListFiltersAudienceAndDeep(t *testing.T) {
	s := newV1(t)
	const desc = "The household assistant. Answers questions, searches the web, remembers durable facts about the person it is talking to."
	for person, tiers := range map[string]string{
		"pers-erin":  `["fast","smart"]`,
		"pers-chris": `["fast","smart","deep"]`,
	} {
		status, body := s.get("/v1/agents", s.cookie(person))
		want := `{"agents":[{"id":"luma","name":"luma","description":"` + desc + `","tiers":` + tiers + `,"default_tier":"fast"}]}`
		if status != http.StatusOK || body != want {
			t.Errorf("%s: %d %s\nwant 200 %s", person, status, body, want)
		}
		status, body = s.get("/v1/agents/luma", s.cookie(person))
		want = `{"id":"luma","name":"luma","description":"` + desc + `","tiers":` + tiers + `,"default_tier":"fast"}`
		if status != http.StatusOK || body != want {
			t.Errorf("%s /v1/agents/luma: %d %s\nwant 200 %s", person, status, body, want)
		}
	}
}

func TestAgentUnknown404(t *testing.T) {
	s := newV1(t)
	c := s.cookie("pers-chris")
	const notFound = `{"code":"not_found","message":"Luma can't find that. It may have been deleted."}`
	for _, id := range []string{"nope", "deep-think"} { // deep-think is kind: subagent
		if status, body := s.get("/v1/agents/"+id, c); status != http.StatusNotFound || body != notFound {
			t.Errorf("/v1/agents/%s: %d %s, want 404 %s", id, status, body, notFound)
		}
	}
}

// The C1 filter, on agent files typed here: audience, kind, and deep for
// admins only, with the default the first tier left.
func TestSummaryFilter(t *testing.T) {
	adminOnly := agents.AgentFile{Name: "ops", Kind: "agent", Tiers: []string{"smart"}, Audience: agents.Audience{Tier: "admin"}}
	deepFirst := agents.AgentFile{Name: "thinker", Kind: "agent", Tiers: []string{"deep", "smart"}}
	deepOnly := agents.AgentFile{Name: "oracle", Kind: "agent", Tiers: []string{"deep"}}
	sub := agents.AgentFile{Name: "helper", Kind: "subagent", Tiers: []string{"fast"}}
	cases := []struct {
		a     agents.AgentFile
		tier  string
		ok    bool
		tiers []string
		def   string
	}{
		{adminOnly, "family", false, nil, ""},
		{adminOnly, "admin", true, []string{"smart"}, "smart"},
		{deepFirst, "family", true, []string{"smart"}, "smart"},
		{deepFirst, "admin", true, []string{"deep", "smart"}, "deep"},
		{deepOnly, "family", false, nil, ""},
		{sub, "admin", false, nil, ""},
	}
	for _, c := range cases {
		s, ok := web.Summary(c.a, c.tier)
		if ok != c.ok || (ok && (strings.Join(s.Tiers, ",") != strings.Join(c.tiers, ",") || s.DefaultTier != c.def)) {
			t.Errorf("%s for %s: %+v %v, want %v %v %q", c.a.Name, c.tier, s, ok, c.ok, c.tiers, c.def)
		}
	}
}
