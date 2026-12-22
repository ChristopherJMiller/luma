// Package janitor is Core's housekeeping loop (Task 15): every ten minutes it
// deletes idle incognito trees, stale unbound uploads, ended web sessions,
// orphaned transcript mirror rows and old text deltas.
package janitor

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/ChristopherJMiller/luma/core/internal/store"
)

// The janitor's schedule and ages (Task 15, S39, S40).
const (
	Interval      = 10 * time.Minute
	IncognitoIdle = 24 * time.Hour     // an incognito tree with no turn for this long goes
	UnboundAge    = 24 * time.Hour     // an upload no message took for this long goes
	DeltaAge      = 7 * 24 * time.Hour // text deltas of a complete message older than this go
	DeltaBatch    = 10000              // at most this many deltas per transaction
)

// Store is what the janitor reads and deletes directly; *store.Store
// implements it.
type Store interface {
	IdleIncognitoTrees(ctx context.Context, before time.Time) ([]store.TreeRef, error)
	DeleteUnboundAttachmentsBefore(ctx context.Context, before time.Time) (int64, error)
	DeleteOrphanTranscripts(ctx context.Context) (int64, error)
	PruneDeltaEvents(ctx context.Context, before time.Time, batch int) (int64, error)
}

// Trees deletes a conversation tree through the one tree-delete path
// (purge, ack, then rows; S39); *sessions.Service implements it.
type Trees interface {
	DeleteTree(ctx context.Context, personID, rootID string) error
}

// WebSessions ends expired, idle and no-longer-admitted web sessions,
// firing OnSessionEnded for each so their WebSockets close; *auth.BFF
// implements it. Never store.DeleteExpiredWebSessions, which fires nothing.
type WebSessions interface {
	Sweep(ctx context.Context) (int, error)
}

// Janitor runs the sweeps.
type Janitor struct {
	st    Store
	trees Trees
	web   WebSessions
	clock func() time.Time
}

// New builds a janitor. A nil clock is time.Now.
func New(st Store, trees Trees, web WebSessions, clock func() time.Time) *Janitor {
	if clock == nil {
		clock = time.Now
	}
	return &Janitor{st: st, trees: trees, web: web, clock: clock}
}

// Run calls RunOnce at once and then every interval until ctx is done.
func (j *Janitor) Run(ctx context.Context, interval time.Duration) {
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		if err := j.RunOnce(ctx); err != nil && ctx.Err() == nil {
			slog.Warn("janitor: a sweep failed; the next run retries", "err", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// RunOnce runs every sweep once. A failing sweep does not stop the others;
// their errors come back joined. Incognito trees go first, so their
// transcripts go with them rather than through the orphan sweep.
func (j *Janitor) RunOnce(ctx context.Context) error {
	now := j.clock()
	var errs []error
	fail := func(sweep string, err error) {
		errs = append(errs, err)
		slog.Warn("janitor: sweep failed", "sweep", sweep, "err", err)
	}

	trees, err := j.st.IdleIncognitoTrees(ctx, now.Add(-IncognitoIdle))
	if err != nil {
		fail("incognito", err)
	}
	deleted := 0
	for _, t := range trees {
		if err := j.trees.DeleteTree(ctx, t.PersonID, t.RootID); err != nil {
			if ctx.Err() != nil {
				return errors.Join(append(errs, ctx.Err())...)
			}
			fail("incognito", err)
			continue
		}
		deleted++
	}

	attachments, err := j.st.DeleteUnboundAttachmentsBefore(ctx, now.Add(-UnboundAge))
	if err != nil {
		fail("attachments", err)
	}
	ended, err := j.web.Sweep(ctx)
	if err != nil {
		fail("web_sessions", err)
	}
	orphans, err := j.st.DeleteOrphanTranscripts(ctx)
	if err != nil {
		fail("transcripts", err)
	}
	deltas, err := j.st.PruneDeltaEvents(ctx, now.Add(-DeltaAge), DeltaBatch)
	if err != nil {
		fail("deltas", err)
	}
	slog.Info("janitor: swept", "incognito_trees", deleted, "attachments", attachments, "web_sessions", ended,
		"orphan_transcript_rows", orphans, "delta_events", deltas)
	return errors.Join(errs...)
}
