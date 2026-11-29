package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/nbd-wtf/go-nostr"
)

// captureLog подменяет журнал 401 на буфер и сбрасывает окно лимита строк.
func captureLog(t *testing.T) *[]string {
	t.Helper()
	lines := &[]string{}
	l := &unauthorizedLog
	l.Lock()
	prevLogf, prevNow := l.logf, l.now
	l.logf = func(format string, args ...any) { *lines = append(*lines, fmt.Sprintf(format, args...)) }
	l.now = time.Now
	l.windowStart = time.Time{}
	l.count, l.dropped = 0, 0
	l.Unlock()
	t.Cleanup(func() {
		l.Lock()
		l.logf, l.now = prevLogf, prevNow
		l.Unlock()
	})
	return lines
}

func signWith(t *testing.T, req *http.Request, u string, createdAt time.Time) {
	t.Helper()
	evt := nostr.Event{
		Kind:      27235,
		CreatedAt: nostr.Timestamp(createdAt.Unix()),
		Tags:      nostr.Tags{{"u", u}, {"method", req.Method}},
	}
	if err := evt.Sign(nostr.GeneratePrivateKey()); err != nil {
		t.Fatalf("sign: %v", err)
	}
	raw, _ := json.Marshal(evt)
	req.Header.Set("Authorization", "Nostr "+base64.StdEncoding.EncodeToString(raw))
}

func run401(t *testing.T, prep func(*http.Request)) string {
	t.Helper()
	lines := captureLog(t)
	handler := newHandler([]byte("topsecret"), time.Hour, defaultURIs(), testAllowedOrigins(), newRateLimiter(30))
	req := httptest.NewRequest(http.MethodGet, "/turn-credentials", nil)
	req.RemoteAddr = "203.0.113.77:5555"
	req.Header.Set("Origin", "https://localhost")
	req.Header.Set("User-Agent", "Mozilla/5.0 (Linux; Android 14; wv)")
	prep(req)
	rec := httptest.NewRecorder()
	handler(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("ожидался 401, получен %d", rec.Code)
	}
	if len(*lines) != 1 {
		t.Fatalf("ожидалась одна строка журнала, получено %d: %v", len(*lines), *lines)
	}
	line := (*lines)[0]
	if strings.Contains(line, "Nostr ") || strings.Contains(line, "topsecret") {
		t.Fatalf("в журнал утёк заголовок Authorization или секрет: %s", line)
	}
	if !strings.Contains(line, `origin="https://localhost"`) || !strings.Contains(line, "Android 14") || !strings.Contains(line, "ip=203.0.113.0/24") {
		t.Fatalf("нет origin/ua/ip: %s", line)
	}
	return line
}

func TestUnauthorizedLog_Missing(t *testing.T) {
	line := run401(t, func(r *http.Request) {})
	if !strings.Contains(line, "reason=missing") {
		t.Fatal(line)
	}
}

func TestUnauthorizedLog_Expired(t *testing.T) {
	line := run401(t, func(r *http.Request) { signWith(t, r, publicURL(r), time.Now().Add(-10*time.Minute)) })
	if !strings.Contains(line, "reason=expired") {
		t.Fatal(line)
	}
}

func TestUnauthorizedLog_URLMismatchShowsBothURLs(t *testing.T) {
	line := run401(t, func(r *http.Request) { signWith(t, r, "https://localhost/api/turn-credentials", time.Now()) })
	if !strings.Contains(line, "reason=url-mismatch") ||
		!strings.Contains(line, `signed="https://localhost/api/turn-credentials"`) ||
		!strings.Contains(line, `expected="http://example.com/turn-credentials"`) {
		t.Fatal(line)
	}
}

func TestUnauthorizedLog_BadSig(t *testing.T) {
	line := run401(t, func(r *http.Request) {
		signWith(t, r, publicURL(r), time.Now())
		raw, _ := base64.StdEncoding.DecodeString(strings.TrimPrefix(r.Header.Get("Authorization"), "Nostr "))
		var evt map[string]any
		_ = json.Unmarshal(raw, &evt)
		evt["content"] = "подмена"
		raw, _ = json.Marshal(evt)
		r.Header.Set("Authorization", "Nostr "+base64.StdEncoding.EncodeToString(raw))
	})
	if !strings.Contains(line, "reason=bad-sig") {
		t.Fatal(line)
	}
}

func TestUnauthorizedLog_Malformed(t *testing.T) {
	line := run401(t, func(r *http.Request) { r.Header.Set("Authorization", "Nostr !!!") })
	if !strings.Contains(line, "reason=malformed") {
		t.Fatal(line)
	}
}

func TestUnauthorizedLog_RateLimitedPerMinute(t *testing.T) {
	lines := captureLog(t)
	base := time.Date(2026, 10, 20, 12, 0, 0, 0, time.UTC)
	now := base
	unauthorizedLog.Lock()
	unauthorizedLog.now = func() time.Time { return now }
	unauthorizedLog.Unlock()
	handler := newHandler([]byte("s"), time.Hour, defaultURIs(), testAllowedOrigins(), newRateLimiter(30))
	for i := 0; i < unauthorizedLogPerMinute+15; i++ {
		req := httptest.NewRequest(http.MethodGet, "/turn-credentials", nil)
		handler(httptest.NewRecorder(), req)
	}
	if len(*lines) != unauthorizedLogPerMinute {
		t.Fatalf("за минуту ожидалось %d строк, получено %d", unauthorizedLogPerMinute, len(*lines))
	}
	now = base.Add(61 * time.Second)
	handler(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/turn-credentials", nil))
	got := *lines
	if !strings.Contains(got[len(got)-2], "ещё 15 строк") || !strings.Contains(got[len(got)-1], "reason=missing") {
		t.Fatalf("нет сводки пропущенных: %v", got[len(got)-2:])
	}
}

func TestMaskIP(t *testing.T) {
	if maskIP("198.51.100.23") != "198.51.100.0/24" || maskIP("garbage") != "?" {
		t.Fatal(maskIP("198.51.100.23"))
	}
	if got := maskIP("2001:db8:1234:5678::"); got != "2001:db8:1234:5600::/56" {
		t.Fatal(got)
	}
}
