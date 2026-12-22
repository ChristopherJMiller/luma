package store_test

import (
	"reflect"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/ChristopherJMiller/luma/core/internal/store"
	"github.com/ChristopherJMiller/luma/core/internal/store/storetest"
)

// pruneSession is the session the delta-pruning test writes under.
const pruneSession = "ses_a"

// insertMessage writes a message row of status in pruneSession directly.
func insertMessage(t *testing.T, conn *pgx.Conn, id, status string) {
	t.Helper()
	if _, err := conn.Exec(ctx, `insert into messages (id, session_id, turn_id, role, content, status)
		values ($1, $2, 'turn-1', 'assistant', '[]', $3)`, id, pruneSession, status); err != nil {
		t.Fatal(err)
	}
}

// insertEvents writes n events of typ for message msgID in pruneSession,
// created age ago.
func insertEvents(t *testing.T, conn *pgx.Conn, typ, msgID string, n int, age time.Duration) {
	t.Helper()
	if _, err := conn.Exec(ctx, `insert into events (session_id, type, payload, created_at)
		select $1, $2, jsonb_build_object('message_id', $3::text, 'text', 'x'), now() - $4::interval
		from generate_series(1, $5)`, pruneSession, typ, msgID, age.String(), n); err != nil {
		t.Fatal(err)
	}
}

func TestJanitorDeletesOrphanTranscripts(t *testing.T) {
	s := storetest.New(t)
	su := storetest.ConnAs(t, s, storetest.Superuser)
	newSession(t, s, "ses_live")
	insertTranscript(t, su, "ses_live", "sdk-1", "u1", `{"a":1}`)
	insertTranscript(t, su, "ses_live", "sdk-1", "u2", `{"a":2}`)
	insertTranscript(t, su, "ses_gone", "sdk-2", "u3", `{"b":1}`)
	insertTranscript(t, su, "ses_gone", "sdk-2", "", `{"b":2}`)

	n, err := s.DeleteOrphanTranscripts(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if n != 2 {
		t.Errorf("deleted %d rows, want the orphan tree's 2", n)
	}
	if got := count(t, su, `select count(*) from sdk_transcript_entries where project_key = 'ses_live'`); got != 2 {
		t.Errorf("the live tree keeps %d transcript rows, want 2", got)
	}
	if got := count(t, su, `select count(*) from sdk_transcript_entries where project_key = 'ses_gone'`); got != 0 {
		t.Errorf("the orphan tree keeps %d transcript rows, want 0", got)
	}
}

func TestJanitorPrunesOldDeltas(t *testing.T) {
	s := storetest.New(t)
	su := storetest.ConnAs(t, s, storetest.Superuser)
	newSession(t, s, "ses_a")
	insertMessage(t, su, "msg_done", "complete")
	insertMessage(t, su, "msg_running", "running")
	insertMessage(t, su, "msg_error", "error")
	const day = 24 * time.Hour
	insertEvents(t, su, "message.text_delta", "msg_done", 3, 8*day)    // go
	insertEvents(t, su, "message.text_delta", "msg_done", 2, 6*day)    // too young
	insertEvents(t, su, "message.text_delta", "msg_running", 1, 8*day) // running message
	insertEvents(t, su, "message.text_delta", "msg_error", 1, 8*day)   // failed message
	insertEvents(t, su, "message.started", "msg_done", 1, 8*day)       // durable
	insertEvents(t, su, "message.completed", "msg_done", 1, 8*day)     // durable
	insertEvents(t, su, "tool.started", "msg_done", 1, 8*day)          // durable

	var batches []int64
	s.SetPruneHook(func(n int64) { batches = append(batches, n) })
	n, err := s.PruneDeltaEvents(ctx, time.Now().Add(-7*day), 10000)
	if err != nil {
		t.Fatal(err)
	}
	if n != 3 {
		t.Errorf("pruned %d events, want the 3 old deltas of the complete message", n)
	}
	if !reflect.DeepEqual(batches, []int64{3}) {
		t.Errorf("transactions = %v, want one of 3", batches)
	}
	want := map[string]int{
		"message.text_delta/msg_done":    2,
		"message.text_delta/msg_running": 1,
		"message.text_delta/msg_error":   1,
		"message.started/msg_done":       1,
		"message.completed/msg_done":     1,
		"tool.started/msg_done":          1,
	}
	rows, err := su.Query(ctx, `select type || '/' || (payload->>'message_id'), count(*)::int from events group by 1`)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]int{}
	for rows.Next() {
		var k string
		var c int
		if err := rows.Scan(&k, &c); err != nil {
			t.Fatal(err)
		}
		got[k] = c
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("events left = %v\nwant %v", got, want)
	}

	// 25 000 old deltas go in transactions of at most 10 000: three of them.
	insertMessage(t, su, "msg_long", "complete")
	insertEvents(t, su, "message.text_delta", "msg_long", 25000, 8*day)
	batches = nil
	n, err = s.PruneDeltaEvents(ctx, time.Now().Add(-7*day), 10000)
	if err != nil {
		t.Fatal(err)
	}
	if n != 25000 {
		t.Errorf("pruned %d events, want 25000", n)
	}
	if !reflect.DeepEqual(batches, []int64{10000, 10000, 5000}) {
		t.Errorf("transactions = %v, want [10000 10000 5000]", batches)
	}
}

func TestPruneDeltaEventsRefusesBadBatch(t *testing.T) {
	s := storetest.New(t)
	if _, err := s.PruneDeltaEvents(ctx, time.Now(), 0); err == nil {
		t.Fatal("batch 0 accepted")
	}
}

func TestIdleIncognitoTrees(t *testing.T) {
	s := storetest.New(t)
	su := storetest.ConnAs(t, s, storetest.Superuser)
	mk := func(id string, incognito bool) {
		t.Helper()
		if _, err := s.CreateSession(ctx, store.Session{
			ID: id, PersonID: "chris", AgentID: "luma", AgentVersion: "abc123",
			Tier: "fast", Model: "claude-haiku-5-5", HelperModel: "claude-haiku-5-5",
			Effort: "low", CacheTTL: "1h", APIWorkspace: "interactive", Source: "web", Incognito: incognito,
		}); err != nil {
			t.Fatal(err)
		}
	}
	mk("ses_idle", true)    // idle for two days: goes
	mk("ses_fresh", true)   // used an hour ago: stays
	mk("ses_forked", true)  // idle root, but a fork was used an hour ago: stays
	mk("ses_running", true) // idle stamp, but running now: stays
	mk("ses_kept", false)   // idle, not incognito: stays
	_, err := s.CreateSession(ctx, store.Session{
		ID: "ses_fork1", RootID: "ses_forked", ParentID: ptr("ses_forked"), PersonID: "chris", AgentID: "luma",
		AgentVersion: "abc123", Tier: "fast", Model: "claude-haiku-5-5", HelperModel: "claude-haiku-5-5",
		Effort: "low", CacheTTL: "1h", APIWorkspace: "interactive", Source: "web", Incognito: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		`update sessions set last_activity_at = now() - interval '48 hours'`,
		`update sessions set last_activity_at = now() - interval '1 hour' where id in ('ses_fresh', 'ses_fork1')`,
		`update sessions set status = 'running' where id = 'ses_running'`,
	} {
		if _, err := su.Exec(ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	got, err := s.IdleIncognitoTrees(ctx, time.Now().Add(-24*time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	want := []store.TreeRef{{PersonID: "chris", RootID: "ses_idle"}}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("idle incognito trees = %v, want %v", got, want)
	}
}

func TestDeleteUnboundAttachmentsBefore(t *testing.T) {
	s := storetest.New(t)
	su := storetest.ConnAs(t, s, storetest.Superuser)
	newSession(t, s, "ses_a")
	insertSized(t, s, "att_old", 10)
	insertSized(t, s, "att_new", 10)
	insertSized(t, s, "att_bound", 10)
	if err := s.BindAttachments(ctx, "chris", "ses_a", []string{"att_bound"}, 1<<20); err != nil {
		t.Fatal(err)
	}
	if _, err := su.Exec(ctx, `update attachments set created_at = now() - interval '25 hours' where id in ('att_old', 'att_bound')`); err != nil {
		t.Fatal(err)
	}
	n, err := s.DeleteUnboundAttachmentsBefore(ctx, time.Now().Add(-24*time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Errorf("deleted %d attachments, want 1 (att_old)", n)
	}
	if got := count(t, su, `select count(*) from attachments where id in ('att_new', 'att_bound')`); got != 2 {
		t.Errorf("%d of the young and the bound attachment are left, want both", got)
	}
}

func ptr(s string) *string { return &s }
