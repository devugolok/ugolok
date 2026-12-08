package federation

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	_ "modernc.org/sqlite"
)

type Store struct {
	db *sql.DB
}

func OpenStore(path string) (*Store, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, fmt.Errorf("federation: открытие БД: %w", err)
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(`PRAGMA busy_timeout = 5000`); err != nil {
		db.Close()
		return nil, err
	}
	s := &Store{db: db}
	if err := s.migrate(); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

func (s *Store) Close() error { return s.db.Close() }

func (s *Store) migrate() error {
	_, err := s.db.Exec(`
		CREATE TABLE IF NOT EXISTS cursor (
			peer TEXT NOT NULL,
			stream TEXT NOT NULL,
			since_sec INTEGER NOT NULL,
			PRIMARY KEY (peer, stream)
		);
		CREATE TABLE IF NOT EXISTS inserted (
			id TEXT PRIMARY KEY,
			peer TEXT NOT NULL,
			kind INTEGER NOT NULL,
			created_at INTEGER NOT NULL,
			inserted_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS local_groups (
			h TEXT PRIMARY KEY,
			seen_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS push_groups (
			h TEXT PRIMARY KEY
		);
		CREATE TABLE IF NOT EXISTS meta (
			k TEXT PRIMARY KEY,
			v INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS home (
			pubkey TEXT PRIMARY KEY,
			relays TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			local_pub INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS outbox (
			id TEXT PRIMARY KEY,
			peer TEXT NOT NULL,
			event_json TEXT NOT NULL,
			enqueued_at INTEGER NOT NULL,
			next_at INTEGER NOT NULL,
			attempts INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS pending (
			id TEXT PRIMARY KEY,
			event_json TEXT NOT NULL,
			enqueued_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS stoplight (
			peer TEXT PRIMARY KEY,
			failures INTEGER NOT NULL,
			open_until INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS inbox_seen (
			id TEXT PRIMARY KEY,
			seen_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS rate (
			scope TEXT NOT NULL,
			k TEXT NOT NULL,
			window INTEGER NOT NULL,
			n INTEGER NOT NULL,
			PRIMARY KEY (scope, k, window)
		);
	`)
	if err != nil {
		return fmt.Errorf("federation: миграция: %w", err)
	}
	return nil
}

func (s *Store) Cursor(ctx context.Context, peer, stream string) (int64, bool, error) {
	var since int64
	err := s.db.QueryRowContext(ctx, `SELECT since_sec FROM cursor WHERE peer = ? AND stream = ?`, peer, stream).Scan(&since)
	if err == sql.ErrNoRows {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, err
	}
	return since, true, nil
}

func (s *Store) SetCursor(ctx context.Context, peer, stream string, since int64) error {
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO cursor (peer, stream, since_sec) VALUES (?, ?, ?)
		ON CONFLICT (peer, stream) DO UPDATE SET since_sec = excluded.since_sec
	`, peer, stream, since)
	return err
}

func (s *Store) Remember(ctx context.Context, id, peer string, kind int, createdAt, insertedAt int64) error {
	_, err := s.db.ExecContext(ctx, `
		INSERT OR IGNORE INTO inserted (id, peer, kind, created_at, inserted_at)
		VALUES (?, ?, ?, ?, ?)
	`, id, peer, kind, createdAt, insertedAt)
	return err
}

// ExpiredGroupIDs — чужие 445 старше границы. Публичные kind и свои события
// в этот журнал не попадают, поэтому удаление по id их не задевает.
func (s *Store) ExpiredGroupIDs(ctx context.Context, before int64) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id FROM inserted WHERE kind = ? AND created_at < ?`, 445, before)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

func (s *Store) Forget(ctx context.Context, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	const batch = 100
	for i := 0; i < len(ids); i += batch {
		end := i + batch
		if end > len(ids) {
			end = len(ids)
		}
		part := ids[i:end]
		q := `DELETE FROM inserted WHERE id IN (` + strings.Repeat("?,", len(part)-1) + `?)`
		args := make([]any, len(part))
		for j, id := range part {
			args[j] = id
		}
		if _, err := s.db.ExecContext(ctx, q, args...); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) JournalOffset(ctx context.Context) (int64, error) {
	var v int64
	err := s.db.QueryRowContext(ctx, `SELECT v FROM meta WHERE k = 'journal_offset'`).Scan(&v)
	if err == sql.ErrNoRows {
		return 0, nil
	}
	return v, err
}

func (s *Store) SetJournalOffset(ctx context.Context, v int64) error {
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO meta (k, v) VALUES ('journal_offset', ?)
		ON CONFLICT (k) DO UPDATE SET v = excluded.v
	`, v)
	return err
}

func (s *Store) AddLocalGroups(ctx context.Context, groups []string, seenAt int64) error {
	for _, h := range CleanGroups(groups) {
		if _, err := s.db.ExecContext(ctx, `
			INSERT INTO local_groups (h, seen_at) VALUES (?, ?)
			ON CONFLICT (h) DO NOTHING
		`, h, seenAt); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) LocalGroups(ctx context.Context) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT h FROM local_groups`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var h string
		if err := rows.Scan(&h); err != nil {
			return nil, err
		}
		out = append(out, h)
	}
	return CleanGroups(out), rows.Err()
}

func (s *Store) ReplacePushGroups(ctx context.Context, groups []string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `DELETE FROM push_groups`); err != nil {
		return err
	}
	for _, h := range CleanGroups(groups) {
		if _, err := tx.ExecContext(ctx, `INSERT INTO push_groups (h) VALUES (?)`, h); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *Store) PushGroups(ctx context.Context) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT h FROM push_groups`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var h string
		if err := rows.Scan(&h); err != nil {
			return nil, err
		}
		out = append(out, h)
	}
	return CleanGroups(out), rows.Err()
}
