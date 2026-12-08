// webhook_store.go — таблица webhooks (ТЗ §4 п.2). Одна строка на pubkey,
// независима от ntfy-регистрации (registrations): у веб-клиента ntfy нет, и
// остров может работать вообще без ntfy.
//
// URL, секрет подписи и self-ключ хранятся только зашифрованными (Sealer,
// AES-GCM). Pubkey в открытом виде не хранится — как и в registrations.
package pushbridge

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// WebhookTTL — решение В7: 90 дней, продление при входе (клиент шлёт PUT).
const WebhookTTL = 90 * 24 * time.Hour

// Маска типов событий. По решению В3 по умолчанию включено всё.
const (
	WebhookKindMessages = 1 << iota // kind 445
	WebhookKindRequests             // kind 1059 — заявки, приглашения в чат
	WebhookKindCalls                // kind 20075
	WebhookKindAll      = WebhookKindMessages | WebhookKindRequests | WebhookKindCalls
)

var webhookKindNames = map[string]int{
	"messages": WebhookKindMessages,
	"requests": WebhookKindRequests,
	"calls":    WebhookKindCalls,
}

func parseKinds(names []string) (int, error) {
	mask := 0
	for _, n := range names {
		bit, ok := webhookKindNames[n]
		if !ok {
			return 0, fmt.Errorf("unknown kind %q", n)
		}
		mask |= bit
	}
	return mask, nil
}

func kindNames(mask int) []string {
	out := []string{}
	for _, n := range []string{"messages", "requests", "calls"} {
		if mask&webhookKindNames[n] != 0 {
			out = append(out, n)
		}
	}
	return out
}

const (
	WebhookPendingVerify = "pending_verify"
	WebhookActive        = "active"
	WebhookDisabled      = "disabled"
)

// Webhook — расшифрованная строка (живёт только в памяти процесса).
type Webhook struct {
	PubkeyHash      string
	URL             string
	Secret          string
	SelfKey         []byte            // nil — «не будить на свои» выключено
	AuthHeaderName  string            // "" — без заголовка авторизации (§5.4)
	AuthHeaderValue string            // секрет; в БД только зашифрованным
	ChatNamesOn     bool              // §3.1 Н1: владелец разрешил имена бесед
	ChatNames       map[string]string // h → имя; в БД только зашифрованным
	Groups          []string
	Kinds           int
	WindowSec       int
	Status          string
	FailStreak      int
	LastOKAt        time.Time
	FirstFailAt     time.Time
	LastError       string
	DisabledReason  string
	CreatedAt       time.Time
	ExpiresAt       time.Time
	ExpiringSentAt  time.Time
}

func migrateWebhooks(db *sql.DB) error {
	if _, err := db.Exec(`
		CREATE TABLE IF NOT EXISTS webhooks (
			pubkey_hash      TEXT PRIMARY KEY,
			url_enc          TEXT NOT NULL,
			secret_enc       TEXT NOT NULL,
			self_key_enc     TEXT NOT NULL DEFAULT '',
			groups_json      TEXT NOT NULL DEFAULT '[]',
			kinds            INTEGER NOT NULL DEFAULT 7,
			window_sec       INTEGER NOT NULL DEFAULT 30,
			status           TEXT NOT NULL DEFAULT 'pending_verify',
			fail_streak      INTEGER NOT NULL DEFAULT 0,
			last_ok_at       INTEGER NOT NULL DEFAULT 0,
			first_fail_at    INTEGER NOT NULL DEFAULT 0,
			last_error       TEXT NOT NULL DEFAULT '',
			disabled_reason  TEXT NOT NULL DEFAULT '',
			created_at       INTEGER NOT NULL,
			expires_at       INTEGER NOT NULL,
			expiring_sent_at INTEGER NOT NULL DEFAULT 0
		)
	`); err != nil {
		return fmt.Errorf("pushbridge: миграция webhooks: %w", err)
	}
	// §5.4 (заголовок авторизации) и §3.1 Н1 (имена бесед) — колонки добавлены
	// позже, ALTER для старых БД.
	for _, col := range []string{"auth_header_name", "auth_header_enc", "chat_names_on", "chat_names_enc"} {
		var n int
		if err := db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('webhooks') WHERE name = ?`, col).Scan(&n); err != nil {
			return fmt.Errorf("pushbridge: миграция webhooks: %w", err)
		}
		if n == 0 {
			typ := `TEXT NOT NULL DEFAULT ''`
			if col == "chat_names_on" {
				typ = `INTEGER NOT NULL DEFAULT 0`
			}
			if _, err := db.Exec(`ALTER TABLE webhooks ADD COLUMN ` + col + ` ` + typ); err != nil {
				return fmt.Errorf("pushbridge: миграция webhooks (%s): %w", col, err)
			}
		}
	}
	return nil
}

type WebhookStore struct {
	db     *sql.DB
	sealer *Sealer
}

func (s *Store) Webhooks(sealer *Sealer) *WebhookStore {
	return &WebhookStore{db: s.db, sealer: sealer}
}

func unixOrZero(t time.Time) int64 {
	if t.IsZero() {
		return 0
	}
	return t.Unix()
}

func timeOrZero(v int64) time.Time {
	if v == 0 {
		return time.Time{}
	}
	return time.Unix(v, 0)
}

func (w *WebhookStore) Upsert(ctx context.Context, wh Webhook) error {
	urlEnc, err := w.sealer.Seal(wh.PubkeyHash, "url", []byte(wh.URL))
	if err != nil {
		return err
	}
	secretEnc, err := w.sealer.Seal(wh.PubkeyHash, "secret", []byte(wh.Secret))
	if err != nil {
		return err
	}
	selfEnc := ""
	if len(wh.SelfKey) > 0 {
		if selfEnc, err = w.sealer.Seal(wh.PubkeyHash, "self", wh.SelfKey); err != nil {
			return err
		}
	}
	headerName, headerEnc := "", ""
	if wh.AuthHeaderName != "" && wh.AuthHeaderValue != "" {
		headerName = wh.AuthHeaderName
		if headerEnc, err = w.sealer.Seal(wh.PubkeyHash, "auth-header", []byte(wh.AuthHeaderValue)); err != nil {
			return err
		}
	}
	namesOn, namesEnc := 0, ""
	if wh.ChatNamesOn {
		namesOn = 1
		if len(wh.ChatNames) > 0 {
			raw, _ := json.Marshal(wh.ChatNames)
			if namesEnc, err = w.sealer.Seal(wh.PubkeyHash, "chat_names", raw); err != nil {
				return err
			}
		}
	}
	groups := wh.Groups
	if groups == nil {
		groups = []string{}
	}
	groupsJSON, _ := json.Marshal(groups)
	_, err = w.db.ExecContext(ctx, `
		INSERT INTO webhooks (pubkey_hash, url_enc, secret_enc, self_key_enc, groups_json, kinds, window_sec,
			status, fail_streak, last_ok_at, first_fail_at, last_error, disabled_reason, created_at, expires_at, expiring_sent_at,
			auth_header_name, auth_header_enc, chat_names_on, chat_names_enc)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(pubkey_hash) DO UPDATE SET
			url_enc = excluded.url_enc, secret_enc = excluded.secret_enc, self_key_enc = excluded.self_key_enc,
			groups_json = excluded.groups_json, kinds = excluded.kinds, window_sec = excluded.window_sec,
			status = excluded.status, fail_streak = excluded.fail_streak, last_ok_at = excluded.last_ok_at,
			first_fail_at = excluded.first_fail_at, last_error = excluded.last_error,
			disabled_reason = excluded.disabled_reason, created_at = excluded.created_at,
			expires_at = excluded.expires_at, expiring_sent_at = excluded.expiring_sent_at,
			auth_header_name = excluded.auth_header_name, auth_header_enc = excluded.auth_header_enc,
			chat_names_on = excluded.chat_names_on, chat_names_enc = excluded.chat_names_enc
	`, wh.PubkeyHash, urlEnc, secretEnc, selfEnc, string(groupsJSON), wh.Kinds, wh.WindowSec,
		wh.Status, wh.FailStreak, unixOrZero(wh.LastOKAt), unixOrZero(wh.FirstFailAt), wh.LastError,
		wh.DisabledReason, wh.CreatedAt.Unix(), wh.ExpiresAt.Unix(), unixOrZero(wh.ExpiringSentAt),
		headerName, headerEnc, namesOn, namesEnc)
	if err != nil {
		return fmt.Errorf("pushbridge: upsert webhook: %w", err)
	}
	return nil
}

const webhookColumns = `pubkey_hash, url_enc, secret_enc, self_key_enc, groups_json, kinds, window_sec, status,
	fail_streak, last_ok_at, first_fail_at, last_error, disabled_reason, created_at, expires_at, expiring_sent_at,
	auth_header_name, auth_header_enc, chat_names_on, chat_names_enc`

func (w *WebhookStore) scan(row rowScanner) (*Webhook, error) {
	var wh Webhook
	var urlEnc, secretEnc, selfEnc, groupsJSON, headerEnc, namesEnc string
	var namesOn int
	var lastOK, firstFail, created, expires, expSent int64
	err := row.Scan(&wh.PubkeyHash, &urlEnc, &secretEnc, &selfEnc, &groupsJSON, &wh.Kinds, &wh.WindowSec, &wh.Status,
		&wh.FailStreak, &lastOK, &firstFail, &wh.LastError, &wh.DisabledReason, &created, &expires, &expSent,
		&wh.AuthHeaderName, &headerEnc, &namesOn, &namesEnc)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("pushbridge: scan webhook: %w", err)
	}
	u, err := w.sealer.Open(wh.PubkeyHash, "url", urlEnc)
	if err != nil {
		return nil, fmt.Errorf("pushbridge: расшифровка url: %w", err)
	}
	sec, err := w.sealer.Open(wh.PubkeyHash, "secret", secretEnc)
	if err != nil {
		return nil, fmt.Errorf("pushbridge: расшифровка секрета: %w", err)
	}
	self, err := w.sealer.Open(wh.PubkeyHash, "self", selfEnc)
	if err != nil {
		return nil, fmt.Errorf("pushbridge: расшифровка self-ключа: %w", err)
	}
	hv, err := w.sealer.Open(wh.PubkeyHash, "auth-header", headerEnc)
	if err != nil {
		return nil, fmt.Errorf("pushbridge: расшифровка заголовка: %w", err)
	}
	wh.URL, wh.Secret, wh.SelfKey, wh.AuthHeaderValue = string(u), string(sec), self, string(hv)
	if wh.AuthHeaderValue == "" {
		wh.AuthHeaderName = ""
	}
	wh.ChatNamesOn = namesOn != 0
	if wh.ChatNamesOn && namesEnc != "" {
		raw, err := w.sealer.Open(wh.PubkeyHash, "chat_names", namesEnc)
		if err != nil {
			return nil, fmt.Errorf("pushbridge: расшифровка имён бесед: %w", err)
		}
		if err := json.Unmarshal(raw, &wh.ChatNames); err != nil {
			return nil, fmt.Errorf("pushbridge: имена бесед: повреждены")
		}
	}
	if err := json.Unmarshal([]byte(groupsJSON), &wh.Groups); err != nil {
		return nil, fmt.Errorf("pushbridge: groups webhook: %w", err)
	}
	wh.LastOKAt, wh.FirstFailAt = timeOrZero(lastOK), timeOrZero(firstFail)
	wh.CreatedAt, wh.ExpiresAt, wh.ExpiringSentAt = time.Unix(created, 0), time.Unix(expires, 0), timeOrZero(expSent)
	return &wh, nil
}

func (w *WebhookStore) Get(ctx context.Context, pubkeyHash string) (*Webhook, error) {
	return w.scan(w.db.QueryRowContext(ctx, `SELECT `+webhookColumns+` FROM webhooks WHERE pubkey_hash = ?`, pubkeyHash))
}

func (w *WebhookStore) Delete(ctx context.Context, pubkeyHash string) error {
	res, err := w.db.ExecContext(ctx, `DELETE FROM webhooks WHERE pubkey_hash = ?`, pubkeyHash)
	if err != nil {
		return fmt.Errorf("pushbridge: delete webhook: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (w *WebhookStore) DeleteExpired(ctx context.Context, now time.Time) (int64, error) {
	res, err := w.db.ExecContext(ctx, `DELETE FROM webhooks WHERE expires_at < ?`, now.Unix())
	if err != nil {
		return 0, err
	}
	n, _ := res.RowsAffected()
	return n, nil
}

// ActiveGroupIDs — объединение h активных вебхуков. URL и секреты не читаются.
func (w *WebhookStore) ActiveGroupIDs(ctx context.Context, now time.Time) ([]string, error) {
	rows, err := w.db.QueryContext(ctx, `SELECT groups_json FROM webhooks WHERE status = ? AND expires_at >= ?`,
		WebhookActive, now.Unix())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	seen := map[string]struct{}{}
	var out []string
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err != nil {
			return nil, err
		}
		var groups []string
		if json.Unmarshal([]byte(raw), &groups) != nil {
			continue
		}
		for _, g := range groups {
			if g == "" {
				continue
			}
			if _, ok := seen[g]; ok {
				continue
			}
			seen[g] = struct{}{}
			out = append(out, g)
		}
	}
	return out, rows.Err()
}

// ActiveForGroup — активные, не истёкшие вебхуки, в чьём списке групп есть h.
// Линейный проход, как AllForGroup у ntfy (остров — десятки/сотни аккаунтов).
// Сначала фильтр по groups_json без расшифровки — расшифровываем только совпавшие.
func (w *WebhookStore) ActiveForGroup(ctx context.Context, groupHex string, now time.Time) ([]Webhook, error) {
	rows, err := w.db.QueryContext(ctx, `SELECT pubkey_hash, groups_json FROM webhooks WHERE status = ? AND expires_at >= ?`,
		WebhookActive, now.Unix())
	if err != nil {
		return nil, err
	}
	var hits []string
	for rows.Next() {
		var ph, gj string
		if err := rows.Scan(&ph, &gj); err != nil {
			rows.Close()
			return nil, err
		}
		var groups []string
		if json.Unmarshal([]byte(gj), &groups) != nil {
			continue
		}
		for _, g := range groups {
			if g == groupHex {
				hits = append(hits, ph)
				break
			}
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]Webhook, 0, len(hits))
	for _, ph := range hits {
		wh, err := w.Get(ctx, ph)
		if err != nil {
			continue
		}
		out = append(out, *wh)
	}
	return out, nil
}

// ExpiringSoon — активные вебхуки, которым осталось меньше d и которым ещё не
// слали type:"expiring" (решение В7: доставка за 3 дня до конца срока).
func (w *WebhookStore) ExpiringSoon(ctx context.Context, now time.Time, d time.Duration) ([]string, error) {
	rows, err := w.db.QueryContext(ctx,
		`SELECT pubkey_hash FROM webhooks WHERE status = ? AND expires_at >= ? AND expires_at < ? AND expiring_sent_at = 0`,
		WebhookActive, now.Unix(), now.Add(d).Unix())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var ph string
		if err := rows.Scan(&ph); err != nil {
			return nil, err
		}
		out = append(out, ph)
	}
	return out, rows.Err()
}
