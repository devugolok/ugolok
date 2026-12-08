package federation

import (
	"context"
	"database/sql"
	"strings"
	"time"
)

func (s *Store) WasInserted(ctx context.Context, id string) (bool, error) {
	var one int
	err := s.db.QueryRowContext(ctx, `SELECT 1 FROM inserted WHERE id = ?`, id).Scan(&one)
	if err == sql.ErrNoRows {
		return false, nil
	}
	return err == nil, err
}

func (s *Store) NoteHome(ctx context.Context, pubkey string, relays []string, createdAt int64, localPub bool) error {
	pubkey = strings.ToLower(strings.TrimSpace(pubkey))
	if len(pubkey) != 64 || !ValidPubkey(pubkey) {
		return nil
	}
	var prev int64
	err := s.db.QueryRowContext(ctx, `SELECT created_at FROM home WHERE pubkey = ?`, pubkey).Scan(&prev)
	if err != nil && err != sql.ErrNoRows {
		return err
	}
	if err == nil && createdAt < prev {
		return nil
	}
	local := 0
	if localPub {
		local = 1
	}
	_, err = s.db.ExecContext(ctx, `
		INSERT INTO home (pubkey, relays, created_at, local_pub) VALUES (?, ?, ?, ?)
		ON CONFLICT (pubkey) DO UPDATE SET
			relays = excluded.relays,
			created_at = excluded.created_at,
			local_pub = excluded.local_pub
	`, pubkey, encodeRelays(relays), createdAt, local)
	return err
}

func (s *Store) LookupHome(ctx context.Context, pubkey string, peers []Peer, publicRelay string) (peerID string, local, known bool, err error) {
	pubkey = strings.ToLower(strings.TrimSpace(pubkey))
	var relays string
	var localPub int
	qerr := s.db.QueryRowContext(ctx, `SELECT relays, local_pub FROM home WHERE pubkey = ?`, pubkey).Scan(&relays, &localPub)
	if qerr == sql.ErrNoRows {
		return "", false, false, nil
	}
	if qerr != nil {
		return "", false, false, qerr
	}
	peerID, local, known = ResolveHome(decodeRelays(relays), peers, publicRelay, localPub == 1)
	return peerID, local, known, nil
}

func (s *Store) GiftOffset(ctx context.Context) (int64, error) {
	var v int64
	err := s.db.QueryRowContext(ctx, `SELECT v FROM meta WHERE k = 'gift_offset'`).Scan(&v)
	if err == sql.ErrNoRows {
		return 0, nil
	}
	return v, err
}

func (s *Store) SetGiftOffset(ctx context.Context, v int64) error {
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO meta (k, v) VALUES ('gift_offset', ?)
		ON CONFLICT (k) DO UPDATE SET v = excluded.v
	`, v)
	return err
}

func (s *Store) Enqueue(ctx context.Context, id, peer, raw string, now int64) error {
	_, err := s.db.ExecContext(ctx, `
		INSERT OR IGNORE INTO outbox (id, peer, event_json, enqueued_at, next_at, attempts)
		VALUES (?, ?, ?, ?, ?, 0)
	`, id, peer, raw, now, now)
	if err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx, `DELETE FROM pending WHERE id = ?`, id)
	return err
}

func (s *Store) Hold(ctx context.Context, id, raw string, now int64) error {
	_, err := s.db.ExecContext(ctx, `
		INSERT OR IGNORE INTO pending (id, event_json, enqueued_at) VALUES (?, ?, ?)
	`, id, raw, now)
	return err
}

type queued struct {
	ID       string
	Peer     string
	Raw      string
	Enqueued int64
	Attempts int
}

func (s *Store) Pending(ctx context.Context, limit int) ([]queued, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, event_json, enqueued_at FROM pending ORDER BY enqueued_at LIMIT ?
	`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []queued
	for rows.Next() {
		var q queued
		if err := rows.Scan(&q.ID, &q.Raw, &q.Enqueued); err != nil {
			return nil, err
		}
		out = append(out, q)
	}
	return out, rows.Err()
}

func (s *Store) Due(ctx context.Context, now int64, limit int) ([]queued, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, peer, event_json, enqueued_at, attempts FROM outbox
		WHERE next_at <= ? ORDER BY next_at LIMIT ?
	`, now, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []queued
	for rows.Next() {
		var q queued
		if err := rows.Scan(&q.ID, &q.Peer, &q.Raw, &q.Enqueued, &q.Attempts); err != nil {
			return nil, err
		}
		out = append(out, q)
	}
	return out, rows.Err()
}

func (s *Store) DropQueued(ctx context.Context, id string) error {
	if _, err := s.db.ExecContext(ctx, `DELETE FROM outbox WHERE id = ?`, id); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM pending WHERE id = ?`, id)
	return err
}

func (s *Store) Schedule(ctx context.Context, id string, attempts int, next int64) error {
	_, err := s.db.ExecContext(ctx, `UPDATE outbox SET attempts = ?, next_at = ? WHERE id = ?`, attempts, next, id)
	return err
}

func (s *Store) PeerPaused(ctx context.Context, peer string, now time.Time) (bool, time.Time, error) {
	var openUntil int64
	err := s.db.QueryRowContext(ctx, `SELECT open_until FROM stoplight WHERE peer = ?`, peer).Scan(&openUntil)
	if err == sql.ErrNoRows {
		return false, time.Time{}, nil
	}
	if err != nil {
		return false, time.Time{}, err
	}
	until := time.Unix(openUntil, 0)
	if openUntil > now.Unix() {
		return true, until, nil
	}
	return false, until, nil
}

func (s *Store) NoteSuccess(ctx context.Context, peer string) error {
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO stoplight (peer, failures, open_until) VALUES (?, 0, 0)
		ON CONFLICT (peer) DO UPDATE SET failures = 0, open_until = 0
	`, peer)
	return err
}

// NoteFailure копит отказы пира. На десятом светофор закрывается на 60 с,
// как Stoplight у Mastodon (порог 10, пауза 60 с).
func (s *Store) NoteFailure(ctx context.Context, peer string, now time.Time) error {
	var failures int
	err := s.db.QueryRowContext(ctx, `SELECT failures FROM stoplight WHERE peer = ?`, peer).Scan(&failures)
	if err == sql.ErrNoRows {
		failures = 0
		err = nil
	}
	if err != nil {
		return err
	}
	failures++
	open := int64(0)
	if failures >= StoplightThreshold {
		open = now.Add(StoplightCooldown).Unix()
		failures = 0
	}
	_, err = s.db.ExecContext(ctx, `
		INSERT INTO stoplight (peer, failures, open_until) VALUES (?, ?, ?)
		ON CONFLICT (peer) DO UPDATE SET failures = excluded.failures, open_until = excluded.open_until
	`, peer, failures, open)
	return err
}

func (s *Store) SeenInbox(ctx context.Context, id string) (bool, error) {
	var one int
	err := s.db.QueryRowContext(ctx, `SELECT 1 FROM inbox_seen WHERE id = ?`, id).Scan(&one)
	if err == sql.ErrNoRows {
		return false, nil
	}
	return err == nil, err
}

func (s *Store) MarkInbox(ctx context.Context, id string, now int64) error {
	_, err := s.db.ExecContext(ctx, `INSERT OR IGNORE INTO inbox_seen (id, seen_at) VALUES (?, ?)`, id, now)
	return err
}

type Limits struct {
	PeerMinute      int
	PeerDay         int
	RecipientMinute int
	RecipientDay    int
}

func (l Limits) orDefault() Limits {
	if l.PeerMinute <= 0 {
		l.PeerMinute = defaultPeerPerMinute
	}
	if l.PeerDay <= 0 {
		l.PeerDay = defaultPeerPerDay
	}
	if l.RecipientMinute <= 0 {
		l.RecipientMinute = defaultRecipientPerMinute
	}
	if l.RecipientDay <= 0 {
		l.RecipientDay = defaultRecipientPerDay
	}
	return l
}

// TakeLimits резервирует одно событие в окнах пира и получателя.
// Не хватает места — счётчики не меняются.
func (s *Store) TakeLimits(ctx context.Context, lim Limits, peerID, recipient string, now time.Time) (bool, error) {
	lim = lim.orDefault()
	minW := now.Unix() / 60
	dayW := now.Unix() / 86400
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	checks := []struct {
		scope string
		key   string
		win   int64
		max   int
	}{
		{"pm", peerID, minW, lim.PeerMinute},
		{"pd", peerID, dayW, lim.PeerDay},
		{"rm", recipient, minW, lim.RecipientMinute},
		{"rd", recipient, dayW, lim.RecipientDay},
	}
	for _, c := range checks {
		var n int
		err := tx.QueryRowContext(ctx, `SELECT n FROM rate WHERE scope = ? AND k = ? AND window = ?`, c.scope, c.key, c.win).Scan(&n)
		if err == sql.ErrNoRows {
			n = 0
			err = nil
		}
		if err != nil {
			return false, err
		}
		if n >= c.max {
			return false, nil
		}
	}
	for _, c := range checks {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO rate (scope, k, window, n) VALUES (?, ?, ?, 1)
			ON CONFLICT (scope, k, window) DO UPDATE SET n = n + 1
		`, c.scope, c.key, c.win); err != nil {
			return false, err
		}
	}
	return true, tx.Commit()
}

func (s *Store) PruneMail(ctx context.Context, before int64, minWindow, dayWindow int64) error {
	if _, err := s.db.ExecContext(ctx, `DELETE FROM outbox WHERE enqueued_at < ?`, before); err != nil {
		return err
	}
	if _, err := s.db.ExecContext(ctx, `DELETE FROM pending WHERE enqueued_at < ?`, before); err != nil {
		return err
	}
	if _, err := s.db.ExecContext(ctx, `DELETE FROM inbox_seen WHERE seen_at < ?`, before); err != nil {
		return err
	}
	if _, err := s.db.ExecContext(ctx, `DELETE FROM rate WHERE scope IN ('pm','rm') AND window < ?`, minWindow); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM rate WHERE scope IN ('pd','rd') AND window < ?`, dayWindow)
	return err
}
