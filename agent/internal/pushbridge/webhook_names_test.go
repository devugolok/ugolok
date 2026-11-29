package pushbridge

import (
	"bytes"
	"context"
	"log"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
)

// Тестовые имена — вымышленные.
const (
	testNameA = "Тестовый Собеседник"
	testNameB = "Bob 🙂"
)

func TestValidateChatNames(t *testing.T) {
	g := strings.Repeat("ab", 32)
	if r := ValidateChatNames(map[string]string{g: testNameA, strings.Repeat("cd", 32): strings.Repeat("я", MaxChatNameRunes)}); r != "" {
		t.Fatalf("годные имена отвергнуты: %s", r)
	}
	bad := []map[string]string{
		{g: ""},
		{g: strings.Repeat("я", MaxChatNameRunes+1)},
		{g: "a\nb"},
		{g: "tab\there"},
		{g: " lead"},
		{g: "trail "},
		{g: "rtl\u202Eevil"},
		{g: "iso\u2066x"},
		{g: "nul\x00"},
		{g: string([]byte{0xff, 0xfe})},
		{"zz": "x"},
		{strings.Repeat("AB", 32): "x"},
		{strings.Repeat("ab", 31): "x"},
	}
	for _, m := range bad {
		if r := ValidateChatNames(m); r != "bad-chat-names" {
			t.Errorf("%q: %q", m, r)
		}
	}
	many := map[string]string{}
	for i := 0; i <= MaxChatNames; i++ {
		many[strings.Repeat("0", 60)+hex4(i)] = "x"
	}
	if r := ValidateChatNames(many); r != "too-many-chat-names" {
		t.Fatalf("лимит записей: %q", r)
	}
}

func hex4(i int) string {
	const digits = "0123456789abcdef"
	return string([]byte{digits[i>>12&15], digits[i>>8&15], digits[i>>4&15], digits[i&15]})
}

func TestChatNamesFor_OrderAndGaps(t *testing.T) {
	g1, g2, g3 := strings.Repeat("a1", 32), strings.Repeat("b2", 32), strings.Repeat("c3", 32)
	wh := &Webhook{Secret: "whsec_x", ChatNamesOn: true, ChatNames: map[string]string{g1: testNameA, g3: testNameB}}
	chats := []string{ChatLabel(wh.Secret, g2), ChatLabel(wh.Secret, g3), ChatLabel(wh.Secret, g1)}
	got := chatNamesFor(wh, chats)
	if len(got) != 3 || got[0] != "" || got[1] != testNameB || got[2] != testNameA {
		t.Fatalf("порядок/пропуски: %q", got)
	}
	if chatNamesFor(wh, []string{ChatLabel(wh.Secret, g2)}) != nil {
		t.Fatal("ни одного имени — поле должно отсутствовать")
	}
	wh.ChatNamesOn = false
	if chatNamesFor(wh, chats) != nil {
		t.Fatal("флажок выключен, а имена уходят")
	}
}

func TestWebhookStore_ChatNamesEncryptedAndMigrated(t *testing.T) {
	ws := newWebhookStore(t)
	g := strings.Repeat("ab", 32)
	putHook(t, ws, "ph", "https://a.example/x", func(w *Webhook) {
		w.Groups = []string{g}
		w.ChatNamesOn, w.ChatNames = true, map[string]string{g: testNameA}
	})
	var on int
	var enc string
	if err := ws.db.QueryRow(`SELECT chat_names_on, chat_names_enc FROM webhooks`).Scan(&on, &enc); err != nil {
		t.Fatal(err)
	}
	if on != 1 || enc == "" || strings.Contains(enc, "Тестовый") || strings.Contains(enc, g) {
		t.Fatal("имена бесед в БД не зашифрованы")
	}
	got, err := ws.Get(context.Background(), "ph")
	if err != nil || !got.ChatNamesOn || got.ChatNames[g] != testNameA {
		t.Fatalf("Get: %v", err)
	}
	old := newTestStore(t).db
	old.Exec(`DROP TABLE webhooks`)
	old.Exec(`CREATE TABLE webhooks (pubkey_hash TEXT PRIMARY KEY, url_enc TEXT NOT NULL, secret_enc TEXT NOT NULL,
		self_key_enc TEXT NOT NULL DEFAULT '', groups_json TEXT NOT NULL DEFAULT '[]', kinds INTEGER NOT NULL DEFAULT 7,
		window_sec INTEGER NOT NULL DEFAULT 30, status TEXT NOT NULL DEFAULT 'pending_verify', fail_streak INTEGER NOT NULL DEFAULT 0,
		last_ok_at INTEGER NOT NULL DEFAULT 0, first_fail_at INTEGER NOT NULL DEFAULT 0, last_error TEXT NOT NULL DEFAULT '',
		disabled_reason TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
		expiring_sent_at INTEGER NOT NULL DEFAULT 0, auth_header_name TEXT NOT NULL DEFAULT '', auth_header_enc TEXT NOT NULL DEFAULT '')`)
	if err := migrateWebhooks(old); err != nil {
		t.Fatal(err)
	}
	if !hasColumn(t, old, "chat_names_on") || !hasColumn(t, old, "chat_names_enc") {
		t.Fatal("ALTER не добавил колонки имён")
	}
}

func TestWebhookAPI_ChatNamesLifecycle(t *testing.T) {
	env := newAPIEnv(t)
	rcv := newMockReceiver(t)
	g1, g2, stray := strings.Repeat("a1", 32), strings.Repeat("b2", 32), strings.Repeat("e5", 32)
	w, out := env.do(t, "POST", "/push/webhook", map[string]any{"url": rcv.srv.URL, "groups": []string{g1, g2}}, true)
	if w.Code != http.StatusCreated || out["chat_names_enabled"] != false || out["chat_names_count"].(float64) != 0 {
		t.Fatalf("POST: %d %v", w.Code, out)
	}
	// По умолчанию выключено: имена без флажка отвергаются.
	if w, out = env.do(t, "PUT", "/push/webhook", map[string]any{"chat_names": map[string]string{g1: testNameA}}, true); w.Code != 400 || out["error"] != "chat-names-disabled" {
		t.Fatalf("имена без флажка: %d %v", w.Code, out)
	}
	pings := len(rcv.ofType(DeliveryPing))
	// Включить + имена (лишнее h, которого нет в groups, отбрасывается).
	w, out = env.do(t, "PUT", "/push/webhook", map[string]any{"chat_names_enabled": true,
		"chat_names": map[string]string{g1: testNameA, g2: testNameB, stray: "Чужой"}}, true)
	if w.Code != 200 || out["chat_names_enabled"] != true || out["chat_names_count"].(float64) != 2 {
		t.Fatalf("включение: %d %v", w.Code, out)
	}
	if len(rcv.ofType(DeliveryPing)) != pings {
		t.Fatal("имена не должны вызывать повторную проверку адреса")
	}
	// GET не отдаёт имена.
	w, out = env.do(t, "GET", "/push/webhook", nil, true)
	if w.Code != 200 || strings.Contains(w.Body.String(), "Тестовый") || out["chat_names"] != nil || out["chat_names_count"].(float64) != 2 {
		t.Fatalf("GET: %s", w.Body.String())
	}
	// Доставка: chat_names рядом с chats.
	env.svc.HandleEvent(context.Background(), RelayEvent{Kind: KindMLSMessage, Tags: [][]string{{"h", g1}}})
	waitFor(t, 3*time.Second, func() bool { return len(rcv.ofType(DeliveryMessage)) == 1 })
	msg := rcv.ofType(DeliveryMessage)[0].body
	if len(msg.Chats) != 1 || len(msg.ChatNames) != 1 || msg.ChatNames[0] != testNameA {
		t.Fatalf("доставка: %+v", msg)
	}
	// Состав групп сократился — имя выбывшей беседы удаляется.
	if w, out = env.do(t, "PUT", "/push/webhook", map[string]any{"groups": []string{g1}}, true); w.Code != 200 || out["chat_names_count"].(float64) != 1 {
		t.Fatalf("сокращение групп: %d %v", w.Code, out)
	}
	// Переименование — полная замена карты.
	if w, out = env.do(t, "PUT", "/push/webhook", map[string]any{"chat_names": map[string]string{g1: testNameB}}, true); w.Code != 200 {
		t.Fatalf("переименование: %d %v", w.Code, out)
	}
	if wh, _ := env.svc.Store.Get(context.Background(), HashPubkey(env.pk)); wh.ChatNames[g1] != testNameB || len(wh.ChatNames) != 1 {
		t.Fatalf("после переименования: %v", len(wh.ChatNames))
	}
	// Выключение удаляет имена на мосту.
	if w, out = env.do(t, "PUT", "/push/webhook", map[string]any{"chat_names_enabled": false}, true); w.Code != 200 || out["chat_names_enabled"] != false || out["chat_names_count"].(float64) != 0 {
		t.Fatalf("выключение: %d %v", w.Code, out)
	}
	var on int
	var enc string
	env.srv.store.db.QueryRow(`SELECT chat_names_on, chat_names_enc FROM webhooks`).Scan(&on, &enc)
	if on != 0 || enc != "" {
		t.Fatal("после выключения имена остались в БД")
	}
	// Окно API ≥10 с; для второй доставки в тесте сокращаем его напрямую в хранилище.
	wh, _ := env.svc.Store.Get(context.Background(), HashPubkey(env.pk))
	wh.WindowSec = 0
	if err := env.svc.Store.Upsert(context.Background(), *wh); err != nil {
		t.Fatal(err)
	}
	env.svc.HandleEvent(context.Background(), RelayEvent{Kind: KindMLSMessage, Tags: [][]string{{"h", g1}}})
	waitFor(t, 3*time.Second, func() bool { return len(rcv.ofType(DeliveryMessage)) == 2 })
	if m := rcv.ofType(DeliveryMessage)[1]; m.body.ChatNames != nil || strings.Contains(string(m.raw), "chat_names") {
		t.Fatal("после выключения имена всё ещё уходят")
	}
}

func TestWebhookAPI_ChatNamesValidation(t *testing.T) {
	env := newAPIEnv(t)
	rcv := newMockReceiver(t)
	g := strings.Repeat("a1", 32)
	if w, _ := env.do(t, "POST", "/push/webhook", map[string]any{"url": rcv.srv.URL, "groups": []string{g},
		"chat_names_enabled": true, "chat_names": map[string]string{g: testNameA}}, true); w.Code != http.StatusCreated {
		t.Fatalf("POST с именами: %d", w.Code)
	}
	for _, c := range []map[string]any{
		{"chat_names": map[string]string{g: "a\r\nb"}},
		{"chat_names": map[string]string{g: strings.Repeat("x", MaxChatNameRunes+1)}},
		{"chat_names": map[string]string{"not-hex": "x"}},
	} {
		if w, _ := env.do(t, "PUT", "/push/webhook", c, true); w.Code != http.StatusBadRequest {
			t.Errorf("%v: %d", c, w.Code)
		}
	}
	if wh, _ := env.svc.Store.Get(context.Background(), HashPubkey(env.pk)); wh.ChatNames[g] != testNameA {
		t.Fatal("отказ испортил сохранённые имена")
	}
}

// Имена не попадают в лог ни при успехе, ни при сбое доставки.
func TestDispatch_ChatNamesNotLogged(t *testing.T) {
	var buf bytes.Buffer
	log.SetOutput(&buf)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	ws := newWebhookStore(t)
	rcv := newMockReceiver(t, 500, 500)
	g := strings.Repeat("d4", 32)
	putHook(t, ws, "ph", rcv.srv.URL, func(w *Webhook) {
		w.Groups = []string{g}
		w.ChatNamesOn, w.ChatNames = true, map[string]string{g: testNameA}
	})
	svc := NewWebhookService(ws, fastOptions())
	svc.HandleEvent(context.Background(), RelayEvent{Kind: KindMLSMessage, Tags: [][]string{{"h", g}}})
	waitFor(t, 3*time.Second, func() bool { return len(rcv.ofType(DeliveryMessage)) >= 1 })
	svc.Dispatcher.Wait()
	if strings.Contains(buf.String(), "Тестовый") || strings.Contains(buf.String(), g) {
		t.Fatal("имя или h в логе")
	}
	if got := rcv.ofType(DeliveryMessage)[0].body.ChatNames; len(got) != 1 || got[0] != testNameA {
		t.Fatalf("тело: %q", got)
	}
}
