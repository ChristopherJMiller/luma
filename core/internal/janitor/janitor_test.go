package janitor_test

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/ChristopherJMiller/luma/core/internal/agents"
	"github.com/ChristopherJMiller/luma/core/internal/attachments"
	"github.com/ChristopherJMiller/luma/core/internal/auth"
	"github.com/ChristopherJMiller/luma/core/internal/janitor"
	"github.com/ChristopherJMiller/luma/core/internal/metrics"
	"github.com/ChristopherJMiller/luma/core/internal/protocol"
	"github.com/ChristopherJMiller/luma/core/internal/sessions"
	"github.com/ChristopherJMiller/luma/core/internal/store"
	"github.com/ChristopherJMiller/luma/core/internal/store/storetest"
)

var bg = context.Background()

// purgeConductor is a connected conductor that answers every frame. Its
// PurgeTree records the root, and whether the root's row still existed when
// the purge arrived (it must: purge, ack, then rows).
type purgeConductor struct {
	st *store.Store

	mu      sync.Mutex
	purged  []string
	rowsMet []bool
}

func (*purgeConductor) Open(context.Context, protocol.HostSpec) error     { return nil }
func (*purgeConductor) SendTurn(context.Context, protocol.TurnSend) error { return nil }
func (*purgeConductor) Interrupt(context.Context, string) error           { return nil }
func (*purgeConductor) Close(context.Context, string, string) error       { return nil }
func (*purgeConductor) Connected() bool                                   { return true }

func (c *purgeConductor) PurgeTree(ctx context.Context, rootID, _ string) error {
	_, err := c.st.Session(ctx, rootID)
	c.mu.Lock()
	defer c.mu.Unlock()
	c.purged = append(c.purged, rootID)
	c.rowsMet = append(c.rowsMet, err == nil)
	return nil
}

type emptyProfile struct{}

func (emptyProfile) Snapshot(context.Context, string) (string, error) { return "", nil }

type openGate struct{}

func (openGate) CheckNewTurn(context.Context) *protocol.ErrorInfo { return nil }

type noWebSessions struct{}

func (noWebSessions) Sweep(context.Context) (int, error) { return 0, nil }

var family = auth.Person{ID: "pers-fam", DisplayName: "Synthetic Family", Tier: "family"}

func TestJanitorDeletesIdleIncognitoOnly(t *testing.T) {
	st := storetest.New(t)
	cat, err := agents.LoadCatalog("../../../agents")
	if err != nil {
		t.Fatal(err)
	}
	live := agents.NewLive(cat)
	cond := &purgeConductor{st: st}
	svc := sessions.NewService(st, live, cond, emptyProfile{}, attachments.NewResolver(st, live), openGate{},
		sessions.NopLedger{}, metrics.NewCore(prometheus.NewRegistry()), time.Now, sessions.Config{})
	yes := true
	create := func(incognito bool) string {
		t.Helper()
		p := protocol.SessionParams{}
		if incognito {
			p.Incognito = &yes
		}
		ses, err := svc.Create(bg, family, protocol.CreateSession{Agent: "luma", Params: p})
		if err != nil {
			t.Fatal(err)
		}
		return ses.ID
	}
	idle, fresh, kept := create(true), create(true), create(false)
	su := storetest.ConnAs(t, st, storetest.Superuser)
	if _, err := su.Exec(bg, `update sessions set last_activity_at = now() - interval '25 hours' where id <> $1`, fresh); err != nil {
		t.Fatal(err)
	}

	j := janitor.New(st, svc, noWebSessions{}, time.Now)
	if err := j.RunOnce(bg); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(cond.purged, []string{idle}) || !reflect.DeepEqual(cond.rowsMet, []bool{true}) {
		t.Errorf("purges = %v (rows present at purge: %v), want only %s, with its rows still there", cond.purged, cond.rowsMet, idle)
	}
	if _, err := st.Session(bg, idle); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("the idle incognito tree is still there (err %v)", err)
	}
	for _, id := range []string{fresh, kept} {
		if _, err := st.Session(bg, id); err != nil {
			t.Errorf("session %s was deleted (%v); only the idle incognito tree may go", id, err)
		}
	}
}

func TestJanitorSweepsWebSessionsThroughBFF(t *testing.T) {
	st := storetest.New(t)
	path := filepath.Join(t.TempDir(), "registry.yaml")
	if err := os.WriteFile(path, []byte("people:\n  p1:\n    display_name: Person One\n    tier: admin\n    household: true\n    emails:\n      google: [a@example.com]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	reg, err := auth.LoadRegistry(path)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(bg)
	defer cancel()
	bff, err := auth.NewBFF(ctx, auth.BFFConfig{
		PublicURL: "http://luma.test", Issuer: "http://127.0.0.1:9/dex", ClientID: "luma-core",
		ClientSecret: "synthetic-secret", SigningKey: bytes.Repeat([]byte{0x42}, 32),
	}, st, reg)
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var endedHashes [][]byte
	bff.OnSessionEnded(func(hash []byte, _ string) {
		mu.Lock()
		defer mu.Unlock()
		endedHashes = append(endedHashes, hash)
	})
	now := time.Now()
	expired := []byte("expired-session-hash-0123456789a")
	current := []byte("current-session-hash-0123456789a")
	for _, w := range []store.WebSession{
		{IDHash: expired, PersonID: "p1", ConnectorID: "google", Email: "a@example.com",
			CreatedAt: now.Add(-48 * time.Hour), LastSeenAt: now.Add(-25 * time.Hour), ExpiresAt: now.Add(-time.Hour)},
		{IDHash: current, PersonID: "p1", ConnectorID: "google", Email: "a@example.com",
			CreatedAt: now.Add(-time.Hour), LastSeenAt: now.Add(-time.Minute), ExpiresAt: now.Add(time.Hour)},
	} {
		if err := st.CreateWebSession(bg, w); err != nil {
			t.Fatal(err)
		}
	}

	if err := janitor.New(st, noTrees{}, bff, time.Now).RunOnce(bg); err != nil {
		t.Fatal(err)
	}
	rows, err := st.ListWebSessions(bg)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 || !bytes.Equal(rows[0].IDHash, current) {
		t.Errorf("web sessions left = %d, want only the current one", len(rows))
	}
	mu.Lock()
	defer mu.Unlock()
	if len(endedHashes) != 1 || !bytes.Equal(endedHashes[0], expired) {
		t.Errorf("OnSessionEnded fired for %d sessions, want once, for the expired one", len(endedHashes))
	}
}

type noTrees struct{}

func (noTrees) DeleteTree(context.Context, string, string) error { return nil }

// fakeStore records each sweep's arguments; failing names the sweeps that
// return an error.
type fakeStore struct {
	failing map[string]bool
	calls   []string
	trees   []store.TreeRef
}

var errBoom = errors.New("boom")

func (f *fakeStore) result(name string) error {
	f.calls = append(f.calls, name)
	if f.failing[name] {
		return errBoom
	}
	return nil
}

func (f *fakeStore) IdleIncognitoTrees(_ context.Context, before time.Time) ([]store.TreeRef, error) {
	f.calls = append(f.calls, "incognito-before="+before.UTC().Format(time.RFC3339))
	if f.failing["incognito"] {
		return nil, errBoom
	}
	return f.trees, nil
}

func (f *fakeStore) DeleteUnboundAttachmentsBefore(_ context.Context, before time.Time) (int64, error) {
	return 0, f.result("attachments-before=" + before.UTC().Format(time.RFC3339))
}

func (f *fakeStore) DeleteOrphanTranscripts(context.Context) (int64, error) {
	return 0, f.result("transcripts")
}

func (f *fakeStore) PruneDeltaEvents(_ context.Context, before time.Time, batch int) (int64, error) {
	if batch != 10000 {
		f.calls = append(f.calls, "deltas-batch-wrong")
	}
	return 0, f.result("deltas-before=" + before.UTC().Format(time.RFC3339))
}

type failingTrees struct{ deleted []string }

func (f *failingTrees) DeleteTree(_ context.Context, _, rootID string) error {
	f.deleted = append(f.deleted, rootID)
	if rootID == "ses_bad" {
		return errBoom
	}
	return nil
}

type failingWeb struct{}

func (failingWeb) Sweep(context.Context) (int, error) { return 0, errBoom }

// A failing sweep does not stop the others, and every age is the plan's.
func TestJanitorKeepsGoingAfterAFailure(t *testing.T) {
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	f := &fakeStore{
		failing: map[string]bool{"transcripts": true},
		trees:   []store.TreeRef{{PersonID: "p", RootID: "ses_bad"}, {PersonID: "p", RootID: "ses_good"}},
	}
	trees := &failingTrees{}
	err := janitor.New(f, trees, failingWeb{}, func() time.Time { return now }).RunOnce(bg)
	if !errors.Is(err, errBoom) {
		t.Fatalf("RunOnce = %v, want the failures joined", err)
	}
	want := []string{
		"incognito-before=2026-12-21T12:00:00Z",
		"attachments-before=2026-12-21T12:00:00Z",
		"transcripts",
		"deltas-before=2026-12-15T12:00:00Z",
	}
	if !reflect.DeepEqual(f.calls, want) {
		t.Errorf("sweeps = %v\nwant %v", f.calls, want)
	}
	if !reflect.DeepEqual(trees.deleted, []string{"ses_bad", "ses_good"}) {
		t.Errorf("trees deleted = %v, want both tried", trees.deleted)
	}
}
