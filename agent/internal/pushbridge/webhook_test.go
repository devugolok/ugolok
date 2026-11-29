package pushbridge

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/nbd-wtf/go-nostr"
)

const testWebhookKey = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
const webhookURLForTest = "https://relay.ugolok.test/api/push/webhook"

// ---- приёмник ----

type hookHit struct {
	body    webhookBody
	raw     []byte
	headers http.Header
}

type mockReceiver struct {
	mu       sync.Mutex
	hits     []hookHit
	statuses []int // по очереди; когда кончились — 200
	srv      *httptest.Server
}

func newMockReceiver(t *testing.T, statuses ...int) *mockReceiver {
	m := &mockReceiver{statuses: statuses}
	m.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw := new(bytes.Buffer)
		raw.ReadFrom(r.Body)
		var b webhookBody
		json.Unmarshal(raw.Bytes(), &b)
		m.mu.Lock()
		m.hits = append(m.hits, hookHit{body: b, raw: raw.Bytes(), headers: r.Header.Clone()})
		code := 200
		if len(m.statuses) > 0 {
			code, m.statuses = m.statuses[0], m.statuses[1:]
		}
		m.mu.Unlock()
		w.WriteHeader(code)
	}))
	t.Cleanup(m.srv.Close)
	return m
}

func (m *mockReceiver) all() []hookHit {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]hookHit(nil), m.hits...)
}

func (m *mockReceiver) ofType(typ string) []hookHit {
	var out []hookHit
	for _, h := range m.all() {
		if h.body.Type == typ {
			out = append(out, h)
		}
	}
	return out
}

func waitFor(t *testing.T, d time.Duration, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("условие не выполнилось за %s", d)
}

func fastOptions() WebhookOptions {
	opt := DefaultWebhookOptions()
	opt.MinWindow = 0
	opt.DefaultWindow = time.Second
	opt.RetryDelays = []time.Duration{50 * time.Millisecond, 50 * time.Millisecond}
	opt.HTTPClient = NewSafeHTTPClient(true)
	opt.Instance = "relay.ugolok.test"
	return opt
}

func newWebhookStore(t *testing.T) *WebhookStore {
	sealer, err := NewSealer(testWebhookKey)
	if err != nil {
		t.Fatal(err)
	}
	return newTestStore(t).Webhooks(sealer)
}

func putHook(t *testing.T, ws *WebhookStore, ph, url string, mutate func(*Webhook)) *Webhook {
	now := time.Now()
	wh := &Webhook{PubkeyHash: ph, URL: url, Secret: "whsec_test", Kinds: WebhookKindAll, WindowSec: 1,
		Status: WebhookActive, CreatedAt: now, ExpiresAt: now.Add(WebhookTTL)}
	if mutate != nil {
		mutate(wh)
	}
	if err := ws.Upsert(context.Background(), *wh); err != nil {
		t.Fatal(err)
	}
	return wh
}

// ---- крипто ----

func TestSealer_RoundTripAndBinding(t *testing.T) {
	s, err := NewSealer(testWebhookKey)
	if err != nil {
		t.Fatal(err)
	}
	sealed, err := s.Seal("ph1", "url", []byte("https://example.org/x"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(sealed, "example") {
		t.Fatal("шифртекст содержит открытый URL")
	}
	got, err := s.Open("ph1", "url", sealed)
	if err != nil || string(got) != "https://example.org/x" {
		t.Fatalf("Open: %q %v", got, err)
	}
	if _, err := s.Open("ph2", "url", sealed); err == nil {
		t.Fatal("шифртекст другого владельца открылся")
	}
	if _, err := s.Open("ph1", "secret", sealed); err == nil {
		t.Fatal("шифртекст другого поля открылся")
	}
	if _, err := NewSealer("abcd"); err == nil {
		t.Fatal("короткий ключ принят")
	}
}

func TestWebhookSecretAndSignature(t *testing.T) {
	sec, err := GenerateWebhookSecret()
	if err != nil || !strings.HasPrefix(sec, "whsec_") {
		t.Fatalf("секрет: %q %v", sec, err)
	}
	raw, _ := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(sec, "whsec_"))
	if len(raw) != 32 {
		t.Fatalf("длина секрета %d", len(raw))
	}
	sig := SignWebhook("whsec_x", 1700000000, []byte(`{"v":1}`))
	if !strings.HasPrefix(sig, "v1=") || len(sig) != 3+64 {
		t.Fatalf("подпись %q", sig)
	}
	if SignWebhook("whsec_y", 1700000000, []byte(`{"v":1}`)) == sig {
		t.Fatal("подпись не зависит от секрета")
	}
	l1, l2 := ChatLabel("whsec_x", "aa"), ChatLabel("whsec_y", "aa")
	if len(l1) != 16 || l1 == l2 || l1 != ChatLabel("whsec_x", "aa") {
		t.Fatalf("метки: %q %q", l1, l2)
	}
}

func TestSelfTag(t *testing.T) {
	key := bytes.Repeat([]byte{7}, 32)
	h := strings.Repeat("ab", 32)
	ts := int64(1700000000)
	ev := RelayEvent{Kind: KindMLSMessage, CreatedAt: ts, Tags: [][]string{{"h", h}, {"un", SelfTagValue(key, KindMLSMessage, h, ts)}}}
	if !IsOwnEvent(key, ev, h) {
		t.Fatal("своё событие не распознано")
	}
	if IsOwnEvent(bytes.Repeat([]byte{8}, 32), ev, h) {
		t.Fatal("чужой ключ распознал событие как своё")
	}
	if IsOwnEvent(nil, ev, h) {
		t.Fatal("без ключа подавление должно быть выключено")
	}
	ev2 := ev
	ev2.CreatedAt = 0 // старый плагин без created_at
	if IsOwnEvent(key, ev2, h) {
		t.Fatal("без created_at подавление должно быть выключено")
	}
	ev3 := ev
	ev3.CreatedAt = ts + 1 // тег от другого события нельзя переиспользовать
	if IsOwnEvent(key, ev3, h) {
		t.Fatal("тег привязан к created_at")
	}
	// Вектор для клиента (src/domain/push/self-tag.test.js).
	if got := SelfTagValue(key, 445, "ab", 1700000000); got != selfTagVector {
		t.Fatalf("вектор self-tag изменился: %s", got)
	}
}

// Тот же вектор проверяет клиентский тест — формат должен совпадать байт в байт.
const selfTagVector = "caad648a1a0e0a189635b2e0e1980de5"

// ---- SSRF ----

func TestValidateWebhookURL(t *testing.T) {
	pol := URLPolicy{DenyHosts: []string{"ugolok.tech"}}
	ok := []string{"https://hooks.example.org/ugolok", "https://example.org:443/x?y=1"}
	for _, u := range ok {
		if _, err := ValidateWebhookURL(u, pol); err != nil {
			t.Errorf("%s: %v", u, err)
		}
	}
	bad := []string{
		"http://example.org/x",
		"https://127.0.0.1/x",
		"https://[::1]/x",
		"https://localhost/x",
		"https://printer.local/x",
		"https://svc.internal/x",
		"https://intranet/x",
		"https://user:pw@example.org/x",
		"https://example.org:8443/x",
		"https://example.org/x#frag",
		"https://relay.ugolok.tech/push",
		"https://ugolok.tech/x",
		"ftp://example.org/x",
		"https://example.org/" + strings.Repeat("a", 600),
	}
	for _, u := range bad {
		if _, err := ValidateWebhookURL(u, pol); err == nil {
			t.Errorf("%s: принят", u)
		}
	}
	allow := URLPolicy{AllowHosts: []string{"hooks.example.org"}}
	if _, err := ValidateWebhookURL("https://other.example.org/x", allow); err == nil {
		t.Error("allow-list не сработал")
	}
	if _, err := ValidateWebhookURL("https://hooks.example.org/x", allow); err != nil {
		t.Errorf("allow-list: %v", err)
	}
}

func TestIsForbiddenIP(t *testing.T) {
	forbidden := []string{"127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254",
		"100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "fc00::1", "fe80::1", "::ffff:127.0.0.1", "64:ff9b::7f00:1"}
	for _, s := range forbidden {
		if !IsForbiddenIP(netip.MustParseAddr(s)) {
			t.Errorf("%s разрешён", s)
		}
	}
	for _, s := range []string{"1.1.1.1", "93.184.216.34", "2606:4700::1111"} {
		if IsForbiddenIP(netip.MustParseAddr(s)) {
			t.Errorf("%s запрещён", s)
		}
	}
}

func TestSafeClientBlocksInternalDial(t *testing.T) {
	rcv := newMockReceiver(t)
	_, err := NewSafeHTTPClient(false).Get(rcv.srv.URL)
	if err == nil || !errors.Is(err, ErrForbiddenAddress) {
		t.Fatalf("ожидался запрет внутреннего адреса, получено %v", err)
	}
	if len(rcv.all()) != 0 {
		t.Fatal("запрос дошёл до внутреннего адреса")
	}
}

func TestSafeClientNoRedirects(t *testing.T) {
	target := newMockReceiver(t)
	redir := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.srv.URL, http.StatusFound)
	}))
	defer redir.Close()
	resp, err := NewSafeHTTPClient(true).Get(redir.URL)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusFound || len(target.all()) != 0 {
		t.Fatal("клиент пошёл по редиректу")
	}
}

// ---- NIP-98 payload ----

func signNIP98(t *testing.T, sk, url, method string, body []byte, withPayload bool) string {
	t.Helper()
	tags := nostr.Tags{{"u", url}, {"method", method}}
	if withPayload {
		sum := sha256.Sum256(body)
		tags = append(tags, nostr.Tag{"payload", hex.EncodeToString(sum[:])})
	}
	evt := nostr.Event{Kind: nip98Kind, CreatedAt: nostr.Now(), Tags: tags}
	if err := evt.Sign(sk); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(evt)
	return "Nostr " + base64.StdEncoding.EncodeToString(raw)
}

func TestVerifyNIP98Body(t *testing.T) {
	sk := nostr.GeneratePrivateKey()
	body := []byte(`{"url":"https://a.example/x"}`)
	mk := func(auth string, b []byte) *http.Request {
		r := httptest.NewRequest(http.MethodPost, webhookURLForTest, bytes.NewReader(b))
		r.Header.Set("Authorization", auth)
		return r
	}
	if _, err := VerifyNIP98Body(mk(signNIP98(t, sk, webhookURLForTest, "POST", body, true), body), webhookURLForTest, body, true); err != nil {
		t.Fatalf("корректный payload: %v", err)
	}
	other := []byte(`{"url":"https://evil.example/x"}`)
	if _, err := VerifyNIP98Body(mk(signNIP98(t, sk, webhookURLForTest, "POST", body, true), other), webhookURLForTest, other, true); NIP98Reason(err) != NIP98ReasonPayload {
		t.Fatalf("подмена тела: %v", err)
	}
	if _, err := VerifyNIP98Body(mk(signNIP98(t, sk, webhookURLForTest, "POST", body, false), body), webhookURLForTest, body, true); NIP98Reason(err) != NIP98ReasonPayload {
		t.Fatalf("нет payload при обязательном: %v", err)
	}
	if _, err := VerifyNIP98Body(mk(signNIP98(t, sk, webhookURLForTest, "POST", body, false), body), webhookURLForTest, body, false); err != nil {
		t.Fatalf("нет payload при необязательном: %v", err)
	}
}

// ---- HTTP API ----

type apiEnv struct {
	srv   *Server
	api   *WebhookAPI
	svc   *WebhookService
	h     http.Handler
	sk    string
	pk    string
	allow bool
}

func newAPIEnv(t *testing.T) *apiEnv {
	srv, _, _ := newTestServer(t)
	sealer, _ := NewSealer(testWebhookKey)
	svc := NewWebhookService(srv.store.Webhooks(sealer), fastOptions())
	env := &apiEnv{srv: srv, svc: svc, allow: true}
	env.api = NewWebhookAPI(svc, WebhookAPIConfig{
		BaseURL:        webhookURLForTest,
		AllowedOrigins: map[string]bool{"https://localhost": true},
		Writers:        func(string) bool { return env.allow },
		validateURL:    func(u string, _ URLPolicy) (string, error) { return u, nil },
	})
	srv.EnableWebhooks(svc, env.api)
	env.h = srv.Routes()
	env.sk = nostr.GeneratePrivateKey()
	env.pk, _ = nostr.GetPublicKey(env.sk)
	return env
}

func (e *apiEnv) do(t *testing.T, method, path string, body any, withPayload bool) (*httptest.ResponseRecorder, map[string]any) {
	t.Helper()
	var raw []byte
	if body != nil {
		raw, _ = json.Marshal(body)
	}
	url := "https://relay.ugolok.test/api" + path
	r := httptest.NewRequest(method, "/push"+strings.TrimPrefix(path, "/push"), bytes.NewReader(raw))
	r.Header.Set("Authorization", signNIP98(t, e.sk, url, method, raw, withPayload))
	w := httptest.NewRecorder()
	e.h.ServeHTTP(w, r)
	var out map[string]any
	json.Unmarshal(w.Body.Bytes(), &out)
	return w, out
}

func TestWebhookAPI_Lifecycle(t *testing.T) {
	env := newAPIEnv(t)
	rcv := newMockReceiver(t)
	group := strings.Repeat("cd", 32)

	w, out := env.do(t, "POST", "/push/webhook", map[string]any{
		"url": rcv.srv.URL, "groups": []string{group}, "window_sec": 10,
	}, true)
	if w.Code != http.StatusCreated {
		t.Fatalf("POST: %d %s", w.Code, w.Body.String())
	}
	secret, _ := out["secret"].(string)
	if !strings.HasPrefix(secret, "whsec_") || out["status"] != WebhookActive {
		t.Fatalf("POST ответ: %v", out)
	}
	pings := rcv.ofType(DeliveryPing)
	if len(pings) != 1 || pings[0].body.Challenge == "" {
		t.Fatalf("ping: %+v", pings)
	}
	ph := pings[0].headers
	if ph.Get("X-Ugolok-Signature") != SignWebhook(secret, mustInt(ph.Get("X-Ugolok-Timestamp")), pings[0].raw) || ph.Get("X-Ugolok-Delivery") == "" {
		t.Fatal("подпись ping не сходится с выданным секретом")
	}

	w, out = env.do(t, "GET", "/push/webhook", nil, true)
	if w.Code != 200 || out["secret"] != nil || out["groups_count"].(float64) != 1 || out["own_suppressed"] != false {
		t.Fatalf("GET: %d %v", w.Code, out)
	}
	// Секрет и URL в БД зашифрованы.
	var urlEnc, secEnc string
	env.srv.store.db.QueryRow(`SELECT url_enc, secret_enc FROM webhooks`).Scan(&urlEnc, &secEnc)
	if strings.Contains(urlEnc, "127.0.0.1") || strings.Contains(secEnc, "whsec_") {
		t.Fatal("url/секрет в БД открытым текстом")
	}

	w, out = env.do(t, "PUT", "/push/webhook", map[string]any{"rotate_secret": true, "kinds": []string{"messages"}, "self_key": strings.Repeat("11", 32)}, true)
	if w.Code != 200 || out["secret"] == nil || out["secret"] == secret || out["own_suppressed"] != true {
		t.Fatalf("PUT rotate: %d %v", w.Code, out)
	}
	if k := out["kinds"].([]any); len(k) != 1 || k[0] != "messages" {
		t.Fatalf("kinds: %v", k)
	}

	w, out = env.do(t, "POST", "/push/webhook/test", nil, true)
	if w.Code != 200 || out["ok"] != true {
		t.Fatalf("test: %d %v", w.Code, out)
	}

	w, _ = env.do(t, "DELETE", "/push/webhook", nil, true)
	if w.Code != http.StatusNoContent {
		t.Fatalf("DELETE: %d", w.Code)
	}
	w, _ = env.do(t, "GET", "/push/webhook", nil, true)
	if w.Code != http.StatusNotFound {
		t.Fatalf("GET после DELETE: %d", w.Code)
	}
}

func mustInt(s string) int64 {
	v, _ := strconv.ParseInt(s, 10, 64)
	return v
}

func TestWebhookAPI_VerificationFails(t *testing.T) {
	env := newAPIEnv(t)
	rcv := newMockReceiver(t, 500)
	w, out := env.do(t, "POST", "/push/webhook", map[string]any{"url": rcv.srv.URL}, true)
	if w.Code != http.StatusCreated || out["status"] != WebhookPendingVerify || out["last_error"] != "http-500" {
		t.Fatalf("ожидался pending_verify: %d %v", w.Code, out)
	}
	// Повторная проверка успешна — вебхук включается.
	w, out = env.do(t, "POST", "/push/webhook/test", nil, true)
	if out["ok"] != true || out["status"].(map[string]any)["status"] != WebhookActive {
		t.Fatalf("test после починки: %d %v", w.Code, out)
	}
}

func TestWebhookAPI_RequiresPayloadTag(t *testing.T) {
	env := newAPIEnv(t)
	rcv := newMockReceiver(t)
	w, _ := env.do(t, "POST", "/push/webhook", map[string]any{"url": rcv.srv.URL}, false)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("без payload: %d", w.Code)
	}
	if len(rcv.all()) != 0 {
		t.Fatal("без авторизации ушёл ping")
	}
}

func TestWebhookAPI_Validation(t *testing.T) {
	env := newAPIEnv(t)
	cases := []map[string]any{
		{},
		{"url": "https://a.example/x", "window_sec": 5},
		{"url": "https://a.example/x", "window_sec": 301},
		{"url": "https://a.example/x", "kinds": []string{"everything"}},
		{"url": "https://a.example/x", "groups": []string{"not-hex"}},
		{"url": "https://a.example/x", "self_key": "abcd"},
	}
	for _, c := range cases {
		if w, _ := env.do(t, "POST", "/push/webhook", c, true); w.Code != http.StatusBadRequest {
			t.Errorf("%v: %d", c, w.Code)
		}
	}
}

func TestWebhookAPI_WritersOnly(t *testing.T) {
	env := newAPIEnv(t)
	env.allow = false
	w, _ := env.do(t, "POST", "/push/webhook", map[string]any{"url": "https://a.example/x"}, true)
	if w.Code != http.StatusForbidden {
		t.Fatalf("не-писатель: %d", w.Code)
	}
}

func TestWebhookAPI_RateLimit(t *testing.T) {
	env := newAPIEnv(t)
	for i := 0; i < webhookMutationsPerHour; i++ {
		if w, _ := env.do(t, "DELETE", "/push/webhook", nil, true); w.Code != http.StatusNoContent {
			t.Fatalf("#%d: %d", i, w.Code)
		}
	}
	if w, _ := env.do(t, "DELETE", "/push/webhook", nil, true); w.Code != http.StatusTooManyRequests {
		t.Fatalf("лимит не сработал: %d", w.Code)
	}
}

func TestWebhookAPI_KillSwitch(t *testing.T) {
	srv, _, _ := newTestServer(t) // EnableWebhooks не вызван = PUSH_WEBHOOK_ENABLED≠1
	r := httptest.NewRequest("POST", "/push/webhook", strings.NewReader(`{}`))
	w := httptest.NewRecorder()
	srv.Routes().ServeHTTP(w, r)
	if w.Code != http.StatusNotFound {
		t.Fatalf("выключенный канал отвечает %d", w.Code)
	}
}

func TestWebhookAPI_CORSPreflight(t *testing.T) {
	env := newAPIEnv(t)
	r := httptest.NewRequest(http.MethodOptions, "/push/webhook", nil)
	r.Header.Set("Origin", "https://localhost")
	w := httptest.NewRecorder()
	env.h.ServeHTTP(w, r)
	if w.Code != http.StatusNoContent || w.Header().Get("Access-Control-Allow-Origin") != "https://localhost" ||
		!strings.Contains(w.Header().Get("Access-Control-Allow-Methods"), "PUT") {
		t.Fatalf("preflight: %d %v", w.Code, w.Header())
	}
}

func TestRegister_OptionalPayloadChecked(t *testing.T) {
	srv, _, _ := newTestServer(t)
	sk := nostr.GeneratePrivateKey()
	body := []byte(`{"topic":"t1","groups":[]}`)
	sum := sha256.Sum256([]byte(`{"topic":"other"}`))
	evt := nostr.Event{Kind: nip98Kind, CreatedAt: nostr.Now(),
		Tags: nostr.Tags{{"u", registerURL}, {"method", "POST"}, {"payload", hex.EncodeToString(sum[:])}}}
	evt.Sign(sk)
	raw, _ := json.Marshal(evt)
	r := httptest.NewRequest("POST", "/push/register", bytes.NewReader(body))
	r.Header.Set("Authorization", "Nostr "+base64.StdEncoding.EncodeToString(raw))
	w := httptest.NewRecorder()
	srv.Routes().ServeHTTP(w, r)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("несовпавший payload на /push/register: %d", w.Code)
	}
}

func TestRegister_WithoutNtfy(t *testing.T) {
	store := newTestStore(t)
	srv := NewServer(store, NewCoalescer(0), nil, []byte("0123456789abcdef0123456789abcdef"), registerURL, "x", nil)
	sk := nostr.GeneratePrivateKey()
	w := httptest.NewRecorder()
	srv.Routes().ServeHTTP(w, signedRegisterRequest(t, sk, "POST", []byte(`{"topic":"t"}`)))
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("без ntfy: %d", w.Code)
	}
	if err := srv.ProcessEvent(context.Background(), RelayEvent{Kind: KindMLSMessage, Tags: [][]string{{"h", "aa"}}}); err != nil {
		t.Fatalf("ProcessEvent без ntfy: %v", err)
	}
}

// ---- доставка ----

func TestDispatch_LeadingAndTailCoalescing(t *testing.T) {
	ws := newWebhookStore(t)
	rcv := newMockReceiver(t)
	g1, g2 := strings.Repeat("a1", 32), strings.Repeat("b2", 32)
	putHook(t, ws, "ph", rcv.srv.URL, func(w *Webhook) { w.Groups = []string{g1, g2} })
	svc := NewWebhookService(ws, fastOptions())
	ctx := context.Background()

	for _, g := range []string{g1, g1, g2, g1} {
		if err := svc.HandleEvent(ctx, RelayEvent{Kind: KindMLSMessage, Tags: [][]string{{"h", g}}}); err != nil {
			t.Fatal(err)
		}
	}
	waitFor(t, 3*time.Second, func() bool { return len(rcv.ofType(DeliveryMessage)) == 2 })
	msgs := rcv.ofType(DeliveryMessage)
	if msgs[0].body.Count != 1 || len(msgs[0].body.Chats) != 1 || msgs[0].body.Chats[0] != ChatLabel("whsec_test", g1) {
		t.Fatalf("первая доставка: %+v", msgs[0].body)
	}
	if msgs[1].body.Count != 3 || len(msgs[1].body.Chats) != 2 {
		t.Fatalf("хвостовая доставка: %+v", msgs[1].body)
	}
	if msgs[1].body.V != 1 || msgs[1].body.Instance != "relay.ugolok.test" || msgs[1].body.FirstAt == 0 {
		t.Fatalf("поля тела: %+v", msgs[1].body)
	}
	for _, m := range msgs {
		if strings.Contains(string(m.raw), g1) || strings.Contains(string(m.raw), g2) {
			t.Fatal("в теле настоящий id группы")
		}
	}
	time.Sleep(1200 * time.Millisecond)
	if n := len(rcv.ofType(DeliveryMessage)); n != 2 {
		t.Fatalf("лишние доставки: %d", n)
	}
}

func TestDispatch_OwnMessagesSuppressed(t *testing.T) {
	ws := newWebhookStore(t)
	rcv := newMockReceiver(t)
	g := strings.Repeat("c3", 32)
	key := bytes.Repeat([]byte{9}, 32)
	putHook(t, ws, "ph", rcv.srv.URL, func(w *Webhook) { w.Groups = []string{g}; w.SelfKey = key })
	svc := NewWebhookService(ws, fastOptions())
	ts := time.Now().Unix()
	own := RelayEvent{Kind: KindMLSMessage, CreatedAt: ts, Tags: [][]string{{"h", g}, {"un", SelfTagValue(key, KindMLSMessage, g, ts)}}}
	svc.HandleEvent(context.Background(), own)
	time.Sleep(200 * time.Millisecond)
	if len(rcv.all()) != 0 {
		t.Fatal("своё сообщение разбудило")
	}
	foreign := RelayEvent{Kind: KindMLSMessage, CreatedAt: ts, Tags: [][]string{{"h", g}, {"un", SelfTagValue(bytes.Repeat([]byte{1}, 32), KindMLSMessage, g, ts)}}}
	svc.HandleEvent(context.Background(), foreign)
	waitFor(t, 2*time.Second, func() bool { return len(rcv.all()) == 1 })
}

func TestDispatch_KindsFilterAndRequestsCalls(t *testing.T) {
	ws := newWebhookStore(t)
	rcv := newMockReceiver(t)
	sk := nostr.GeneratePrivateKey()
	pk, _ := nostr.GetPublicKey(sk)
	putHook(t, ws, HashPubkey(pk), rcv.srv.URL, func(w *Webhook) { w.Kinds = WebhookKindCalls | WebhookKindMessages })
	svc := NewWebhookService(ws, fastOptions())
	ctx := context.Background()
	svc.HandleEvent(ctx, RelayEvent{Kind: KindGiftWrap, Tags: [][]string{{"p", pk}}}) // запросы выключены
	for i := 0; i < 3; i++ {                                                          // одна сессия звонка
		svc.HandleEvent(ctx, RelayEvent{Kind: KindCallSignal, Tags: [][]string{{"p", pk}}})
	}
	waitFor(t, 2*time.Second, func() bool { return len(rcv.ofType(DeliveryCall)) == 1 })
	time.Sleep(300 * time.Millisecond)
	if len(rcv.ofType(DeliveryRequest)) != 0 || len(rcv.ofType(DeliveryCall)) != 1 {
		t.Fatalf("доставки: %+v", rcv.all())
	}
}

func TestDispatch_RetryMergesBatch(t *testing.T) {
	ws := newWebhookStore(t)
	rcv := newMockReceiver(t, 503)
	g := strings.Repeat("d4", 32)
	putHook(t, ws, "ph", rcv.srv.URL, func(w *Webhook) { w.Groups = []string{g} })
	svc := NewWebhookService(ws, fastOptions())
	svc.HandleEvent(context.Background(), RelayEvent{Kind: KindMLSMessage, Tags: [][]string{{"h", g}}})
	waitFor(t, 2*time.Second, func() bool { return len(rcv.all()) == 1 })
	svc.HandleEvent(context.Background(), RelayEvent{Kind: KindMLSMessage, Tags: [][]string{{"h", g}}})
	waitFor(t, 2*time.Second, func() bool { return len(rcv.all()) == 2 })
	if c := rcv.all()[1].body.Count; c != 2 {
		t.Fatalf("повтор должен склеить 2 события, count=%d", c)
	}
	wh, _ := ws.Get(context.Background(), "ph")
	if wh.FailStreak != 0 || wh.LastOKAt.IsZero() {
		t.Fatalf("после успеха серия не сброшена: %+v", wh)
	}
}

func TestDispatch_AutoDisable(t *testing.T) {
	ws := newWebhookStore(t)
	rcv := newMockReceiver(t, 400, 400, 400)
	sk := nostr.GeneratePrivateKey()
	pk, _ := nostr.GetPublicKey(sk)
	ph := HashPubkey(pk)
	putHook(t, ws, ph, rcv.srv.URL, nil)
	opt := fastOptions()
	opt.DisableAfterFailures = 2
	svc := NewWebhookService(ws, opt)
	svc.HandleEvent(context.Background(), RelayEvent{Kind: KindGiftWrap, Tags: [][]string{{"p", pk}}})
	waitFor(t, 2*time.Second, func() bool { wh, _ := ws.Get(context.Background(), ph); return wh.FailStreak == 1 })
	if len(rcv.all()) != 1 {
		t.Fatal("4xx не должен повторяться")
	}
	time.Sleep(1100 * time.Millisecond)
	svc.HandleEvent(context.Background(), RelayEvent{Kind: KindGiftWrap, Tags: [][]string{{"p", pk}}})
	waitFor(t, 2*time.Second, func() bool { wh, _ := ws.Get(context.Background(), ph); return wh.Status == WebhookDisabled })
	wh, _ := ws.Get(context.Background(), ph)
	if wh.DisabledReason != "failures" || wh.LastError != "http-400" {
		t.Fatalf("выключение: %+v", wh)
	}
	svc.HandleEvent(context.Background(), RelayEvent{Kind: KindGiftWrap, Tags: [][]string{{"p", pk}}})
	time.Sleep(200 * time.Millisecond)
	if len(rcv.all()) != 2 {
		t.Fatal("выключенный вебхук получил доставку")
	}
}

func TestDispatch_HourlyCap(t *testing.T) {
	ws := newWebhookStore(t)
	rcv := newMockReceiver(t)
	sk := nostr.GeneratePrivateKey()
	pk, _ := nostr.GetPublicKey(sk)
	putHook(t, ws, HashPubkey(pk), rcv.srv.URL, nil)
	opt := fastOptions()
	opt.HourlyCap = 1
	opt.CallSessionGap = 0
	svc := NewWebhookService(ws, opt)
	for i := 0; i < 3; i++ {
		svc.HandleEvent(context.Background(), RelayEvent{Kind: KindCallSignal, Tags: [][]string{{"p", pk}}})
		svc.Dispatcher.Wait()
	}
	if n := len(rcv.all()); n != 1 {
		t.Fatalf("часовой потолок: %d доставок", n)
	}
}

func TestMaintain_ExpiringAndExpired(t *testing.T) {
	ws := newWebhookStore(t)
	rcv := newMockReceiver(t)
	putHook(t, ws, "soon", rcv.srv.URL, func(w *Webhook) { w.ExpiresAt = time.Now().Add(48 * time.Hour) })
	putHook(t, ws, "gone", rcv.srv.URL, func(w *Webhook) { w.ExpiresAt = time.Now().Add(-time.Minute) })
	svc := NewWebhookService(ws, fastOptions())
	svc.Maintain(context.Background(), time.Now())
	svc.Maintain(context.Background(), time.Now())
	if n := len(rcv.ofType(DeliveryExpiring)); n != 1 {
		t.Fatalf("expiring: %d", n)
	}
	if _, err := ws.Get(context.Background(), "gone"); err != ErrNotFound {
		t.Fatalf("истёкший не удалён: %v", err)
	}
}
