package pushbridge

import (
	"context"
	"database/sql"
	"net/http"
	"strings"
	"testing"
	"time"
)

// Тестовые значения заголовка — не настоящие ключи.
const (
	testHeaderName  = "X-Sender-Key"
	testHeaderValue = "sk_test_header_value_0123456789"
)

func TestValidateAuthHeader(t *testing.T) {
	okNames := []string{"Authorization", "X-Sender-Key", "x-api-key", "X_Weird.Token~1", strings.Repeat("a", MaxAuthHeaderName)}
	for _, n := range okNames {
		if r := ValidateAuthHeaderName(n); r != "" {
			t.Errorf("%q отвергнуто: %s", n, r)
		}
	}
	bad := map[string]string{
		"":                                       "bad-header-name",
		strings.Repeat("a", MaxAuthHeaderName+1): "bad-header-name",
		"X Sender":                               "bad-header-name",
		"X-Key:":                                 "bad-header-name",
		"X-Key\r\nEvil":                          "bad-header-name",
		"Ключ":                                   "bad-header-name",
		"(comment)":                              "bad-header-name",
		"Host":                                   "reserved-header",
		"content-length":                         "reserved-header",
		"Content-Type":                           "reserved-header",
		"Transfer-Encoding":                      "reserved-header",
		"CONNECTION":                             "reserved-header",
		"Upgrade":                                "reserved-header",
		"TE":                                     "reserved-header",
		"Trailer":                                "reserved-header",
		"Keep-Alive":                             "reserved-header",
		"Proxy-Authorization":                    "reserved-header",
		"proxy-connection":                       "reserved-header",
		"Cookie":                                 "reserved-header",
		"X-Ugolok-Signature":                     "reserved-header",
		"x-ugolok-timestamp":                     "reserved-header",
		"X-Ugolok-Anything":                      "reserved-header",
	}
	for n, want := range bad {
		if r := ValidateAuthHeaderName(n); r != want {
			t.Errorf("%q: %q, ожидалось %q", n, r, want)
		}
	}
	if r := ValidateAuthHeaderValue("Bearer abc.DEF-123 ~!"); r != "" {
		t.Errorf("годное значение отвергнуто: %s", r)
	}
	if r := ValidateAuthHeaderValue(strings.Repeat("v", MaxAuthHeaderValue)); r != "" {
		t.Errorf("значение предельной длины отвергнуто: %s", r)
	}
	for _, v := range []string{"", strings.Repeat("v", MaxAuthHeaderValue+1), "a\r\nX-Evil: 1", "a\nb", "tab\there", "ключ", "nul\x00", "del\x7f"} {
		if r := ValidateAuthHeaderValue(v); r != "bad-header-value" {
			t.Errorf("%q: %q", v, r)
		}
	}
}

func TestWebhookStore_AuthHeaderEncryptedAndMigrated(t *testing.T) {
	ws := newWebhookStore(t)
	putHook(t, ws, "ph", "https://a.example/x", func(w *Webhook) {
		w.AuthHeaderName, w.AuthHeaderValue = testHeaderName, testHeaderValue
	})
	var name, enc string
	if err := ws.db.QueryRow(`SELECT auth_header_name, auth_header_enc FROM webhooks`).Scan(&name, &enc); err != nil {
		t.Fatal(err)
	}
	if name != testHeaderName || enc == "" || strings.Contains(enc, "sk_test") {
		t.Fatal("значение заголовка в БД не зашифровано")
	}
	got, err := ws.Get(context.Background(), "ph")
	if err != nil || got.AuthHeaderName != testHeaderName || got.AuthHeaderValue != testHeaderValue {
		t.Fatalf("Get: %v %v", got, err)
	}
	// Миграция идемпотентна и добавляет колонки в старую таблицу.
	if err := migrateWebhooks(ws.db); err != nil {
		t.Fatal(err)
	}
	old := newTestStore(t).db
	old.Exec(`DROP TABLE webhooks`)
	old.Exec(`CREATE TABLE webhooks (pubkey_hash TEXT PRIMARY KEY, url_enc TEXT NOT NULL, secret_enc TEXT NOT NULL,
		self_key_enc TEXT NOT NULL DEFAULT '', groups_json TEXT NOT NULL DEFAULT '[]', kinds INTEGER NOT NULL DEFAULT 7,
		window_sec INTEGER NOT NULL DEFAULT 30, status TEXT NOT NULL DEFAULT 'pending_verify', fail_streak INTEGER NOT NULL DEFAULT 0,
		last_ok_at INTEGER NOT NULL DEFAULT 0, first_fail_at INTEGER NOT NULL DEFAULT 0, last_error TEXT NOT NULL DEFAULT '',
		disabled_reason TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
		expiring_sent_at INTEGER NOT NULL DEFAULT 0)`)
	if err := migrateWebhooks(old); err != nil {
		t.Fatal(err)
	}
	if !hasColumn(t, old, "auth_header_name") || !hasColumn(t, old, "auth_header_enc") {
		t.Fatal("ALTER не добавил колонки")
	}
}

func hasColumn(t *testing.T, db *sql.DB, col string) bool {
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('webhooks') WHERE name = ?`, col).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n == 1
}

func TestWebhookAPI_AuthHeaderLifecycle(t *testing.T) {
	env := newAPIEnv(t)
	rcv := newMockReceiver(t)
	w, out := env.do(t, "POST", "/push/webhook", map[string]any{
		"url": rcv.srv.URL, "auth_header_name": testHeaderName, "auth_header_value": testHeaderValue,
	}, true)
	if w.Code != http.StatusCreated || out["auth_header_name"] != testHeaderName || out["auth_header_set"] != true {
		t.Fatalf("POST: %d %v", w.Code, out)
	}
	if strings.Contains(w.Body.String(), testHeaderValue) {
		t.Fatal("значение заголовка в ответе POST")
	}
	secret := out["secret"].(string)
	pings := rcv.ofType(DeliveryPing)
	if len(pings) != 1 || pings[0].headers.Get(testHeaderName) != testHeaderValue {
		t.Fatal("ping без заголовка авторизации")
	}
	h := pings[0].headers
	if h.Get("X-Ugolok-Signature") != SignWebhook(secret, mustInt(h.Get("X-Ugolok-Timestamp")), pings[0].raw) {
		t.Fatal("HMAC-подпись пропала рядом с заголовком")
	}

	w, out = env.do(t, "GET", "/push/webhook", nil, true)
	if w.Code != 200 || out["auth_header_name"] != testHeaderName || out["auth_header_set"] != true ||
		strings.Contains(w.Body.String(), testHeaderValue) {
		t.Fatalf("GET: %d %s", w.Code, w.Body.String())
	}

	// /test — тоже с заголовком.
	w, out = env.do(t, "POST", "/push/webhook/test", nil, true)
	if w.Code != 200 || out["ok"] != true || strings.Contains(w.Body.String(), testHeaderValue) {
		t.Fatalf("test: %d", w.Code)
	}
	if p := rcv.ofType(DeliveryPing); len(p) != 2 || p[1].headers.Get(testHeaderName) != testHeaderValue {
		t.Fatal("тестовый ping без заголовка")
	}

	// PUT без полей заголовка его не трогает и не перепроверяет.
	if w, out = env.do(t, "PUT", "/push/webhook", map[string]any{"window_sec": 60}, true); w.Code != 200 || out["auth_header_set"] != true {
		t.Fatalf("PUT window: %d %v", w.Code, out)
	}
	if n := len(rcv.ofType(DeliveryPing)); n != 2 {
		t.Fatalf("лишний ping: %d", n)
	}

	// Замена значения — новый ping уже с новым значением.
	if w, out = env.do(t, "PUT", "/push/webhook", map[string]any{"auth_header_value": "sk_test_rotated"}, true); w.Code != 200 || out["status"] != WebhookActive {
		t.Fatalf("PUT value: %d %v", w.Code, out)
	}
	if p := rcv.ofType(DeliveryPing); len(p) != 3 || p[2].headers.Get(testHeaderName) != "sk_test_rotated" {
		t.Fatal("после замены ушло старое значение")
	}

	// Переименование без значения — значение сохраняется.
	if w, out = env.do(t, "PUT", "/push/webhook", map[string]any{"auth_header_name": "Authorization"}, true); w.Code != 200 || out["auth_header_name"] != "Authorization" {
		t.Fatalf("PUT rename: %d %v", w.Code, out)
	}
	if p := rcv.ofType(DeliveryPing); p[len(p)-1].headers.Get("Authorization") != "sk_test_rotated" || p[len(p)-1].headers.Get(testHeaderName) != "" {
		t.Fatal("переименование не сохранило значение")
	}

	// Сброс.
	if w, out = env.do(t, "PUT", "/push/webhook", map[string]any{"auth_header_name": ""}, true); w.Code != 200 || out["auth_header_set"] != false || out["auth_header_name"] != nil {
		t.Fatalf("PUT clear: %d %v", w.Code, out)
	}
	var enc string
	env.srv.store.db.QueryRow(`SELECT auth_header_enc FROM webhooks`).Scan(&enc)
	if enc != "" {
		t.Fatal("после сброса в БД осталось значение")
	}
	if p := rcv.ofType(DeliveryPing); p[len(p)-1].headers.Get("Authorization") != "" {
		t.Fatal("после сброса заголовок всё ещё шлётся")
	}
}

func TestWebhookAPI_AuthHeaderValidationOnCreate(t *testing.T) {
	env := newAPIEnv(t)
	rcv := newMockReceiver(t)
	for _, c := range []map[string]any{
		{"url": rcv.srv.URL, "auth_header_name": "Host", "auth_header_value": "x"},
		{"url": rcv.srv.URL, "auth_header_name": "X-Key"},
		{"url": rcv.srv.URL, "auth_header_value": "orphan"},
		{"url": rcv.srv.URL, "auth_header_name": "Bad Name", "auth_header_value": "x"},
	} {
		if w, _ := env.do(t, "POST", "/push/webhook", c, true); w.Code != http.StatusBadRequest {
			t.Errorf("%v: %d", c, w.Code)
		}
	}
	if len(rcv.all()) != 0 {
		t.Fatal("ping ушёл при ошибке валидации")
	}
}

func TestDispatch_AuthHeaderOnEveryDelivery(t *testing.T) {
	ws := newWebhookStore(t)
	rcv := newMockReceiver(t)
	g := strings.Repeat("d4", 32)
	wh := putHook(t, ws, "ph", rcv.srv.URL, func(w *Webhook) {
		w.Groups = []string{g}
		w.AuthHeaderName, w.AuthHeaderValue = testHeaderName, testHeaderValue
	})
	svc := NewWebhookService(ws, fastOptions())
	ctx := context.Background()
	svc.HandleEvent(ctx, RelayEvent{Kind: KindMLSMessage, Tags: [][]string{{"h", g}}})
	waitFor(t, 3*time.Second, func() bool { return len(rcv.ofType(DeliveryMessage)) == 1 })
	svc.Dispatcher.SendExpiring(ctx, wh)
	for _, hit := range rcv.all() {
		if hit.headers.Get(testHeaderName) != testHeaderValue || hit.headers.Get("X-Ugolok-Signature") == "" {
			t.Fatalf("%s: заголовок или подпись отсутствует", hit.body.Type)
		}
		if strings.Contains(string(hit.raw), testHeaderValue) {
			t.Fatal("значение заголовка попало в тело")
		}
	}
	if len(rcv.ofType(DeliveryExpiring)) != 1 {
		t.Fatal("нет expiring")
	}
}

// Отказы валидации в PUT не меняют сохранённый заголовок (отдельный env —
// у мутаций лимит 10 в час на ключ).
func TestWebhookAPI_AuthHeaderRejectedPutKeepsOld(t *testing.T) {
	env := newAPIEnv(t)
	rcv := newMockReceiver(t)
	if w, _ := env.do(t, "POST", "/push/webhook", map[string]any{
		"url": rcv.srv.URL, "auth_header_name": testHeaderName, "auth_header_value": testHeaderValue,
	}, true); w.Code != http.StatusCreated {
		t.Fatalf("POST: %d", w.Code)
	}
	// Ошибки валидации не меняют сохранённое.
	for _, c := range []map[string]any{
		{"auth_header_name": "X-Ugolok-Signature"},
		{"auth_header_name": "Cookie"},
		{"auth_header_value": "a\r\nX-Evil: 1"},
		{"auth_header_value": ""},
		{"auth_header_name": "", "auth_header_value": "orphan"},
	} {
		if w, _ := env.do(t, "PUT", "/push/webhook", c, true); w.Code != http.StatusBadRequest {
			t.Errorf("%v: %d", c, w.Code)
		}
	}
	if _, out := env.do(t, "GET", "/push/webhook", nil, true); out["auth_header_name"] != testHeaderName || out["auth_header_set"] != true {
		t.Fatalf("после отказов: %v", out)
	}

	wh, err := env.svc.Store.Get(context.Background(), HashPubkey(env.pk))
	if err != nil || wh.AuthHeaderValue != testHeaderValue {
		t.Fatal("значение заголовка изменилось после отказов")
	}
}
