package store

import (
	"context"
	"errors"
	"time"
)

// TreeRef names one conversation tree: its root and its owner.
type TreeRef struct {
	PersonID, RootID string
}

// IdleIncognitoTrees returns the incognito trees with no activity since
// before. A tree counts as idle only if none of its sessions started a turn
// at or after before (last_activity_at) and none is running now. The
// janitor deletes each one through the session service (S39), never here.
func (s *Store) IdleIncognitoTrees(ctx context.Context, before time.Time) ([]TreeRef, error) {
	rows, err := s.pool.Query(ctx, `select r.person_id, r.id from sessions r
		where r.id = r.root_id and r.incognito
		  and not exists (select 1 from sessions t where t.root_id = r.id
		                  and (t.last_activity_at >= $1 or t.status = 'running'))
		order by r.id`, before)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []TreeRef
	for rows.Next() {
		var t TreeRef
		if err := rows.Scan(&t.PersonID, &t.RootID); err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// DeleteUnboundAttachmentsBefore deletes every upload that no message took
// and that was uploaded before before, and returns how many went.
func (s *Store) DeleteUnboundAttachmentsBefore(ctx context.Context, before time.Time) (int64, error) {
	tag, err := s.pool.Exec(ctx, `delete from attachments where root_id is null and created_at < $1`, before)
	if err != nil {
		return 0, err
	}
	return tag.RowsAffected(), nil
}

// DeleteOrphanTranscripts deletes the SDK transcript mirror rows whose
// project_key (a tree's root id) matches no session: a mirror write that
// landed after its tree was deleted (S39). The root row is created before any
// host opens, so a live tree never matches.
func (s *Store) DeleteOrphanTranscripts(ctx context.Context) (int64, error) {
	tag, err := s.pool.Exec(ctx, `delete from sdk_transcript_entries t
		where not exists (select 1 from sessions s where s.id = t.project_key)`)
	if err != nil {
		return 0, err
	}
	return tag.RowsAffected(), nil
}

// deltaEventType is the one Relaxed event kind (Task 9a). A new Relaxed kind
// joins PruneDeltaEvents in its own commit (S40).
const deltaEventType = "message.text_delta"

// PruneDeltaEvents deletes message.text_delta events older than before whose
// message is complete, at most batch rows per transaction, until none is
// left, and returns how many went (S40). Every durable event stays, so
// message.started and message.completed still replay, and an old tree's text
// comes from its completed messages (P23). Deltas of a running or failed
// message stay.
func (s *Store) PruneDeltaEvents(ctx context.Context, before time.Time, batch int) (int64, error) {
	if batch <= 0 {
		return 0, errors.New("store: PruneDeltaEvents needs a positive batch")
	}
	var total int64
	for {
		tag, err := s.pool.Exec(ctx, `delete from events where id in (
			select e.id from events e
			join messages m on m.id = e.payload->>'message_id'
			where e.type = $1 and e.created_at < $2 and m.status = 'complete'
			order by e.id limit $3)`, deltaEventType, before, batch)
		if err != nil {
			return total, err
		}
		n := tag.RowsAffected()
		total += n
		if s.pruneHook != nil {
			s.pruneHook(n)
		}
		if n < int64(batch) {
			return total, nil
		}
		if err := ctx.Err(); err != nil {
			return total, err
		}
	}
}
