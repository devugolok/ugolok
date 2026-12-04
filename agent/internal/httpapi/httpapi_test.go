package httpapi

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"ugolok.tech/agent/internal/auth"
	"ugolok.tech/agent/internal/turncreds"
)

var errBoom = errors.New("boom")

func TestStatus_AuthorizedRequestReturnsJSON(t *testing.T) {
	token, err := auth.GenerateToken()
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	mux := NewServer(token, func() Status {
		return Status{Version: "dev", UptimeSeconds: 42}
	}, nil)

	req := httptest.NewRequest(http.MethodGet, "/status", nil)
	req.Header.Set("Authorization", "Bearer "+auth.EncodeToken(token))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d, body: %s", rec.Code, rec.Body.String())
	}
	ct := rec.Header().Get("Content-Type")
	if ct != "application/json" && ct != "application/json; charset=utf-8" {
		t.Fatalf("expected JSON content type, got %q", ct)
	}

	var got Status
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("response body is not valid JSON: %v (%s)", err, rec.Body.String())
	}
	if got.Version != "dev" || got.UptimeSeconds != 42 {
		t.Fatalf("unexpected status body: %+v", got)
	}
}

func TestPushURL_OnlyRelayDomain(t *testing.T) {
	if got := PushURL("relay.example.com"); got != "https://relay.example.com/push" {
		t.Fatalf("got %q", got)
	}
	for _, bad := range []string{"", "https://relay.example.com/push", "203.0.113.5:8443", "relay.example.com/push"} {
		if got := PushURL(bad); got != "" {
			t.Fatalf("PushURL(%q) = %q, хотим пусто", bad, got)
		}
	}
}

func TestStatus_IncludesPushWhenSet(t *testing.T) {
	token, _ := auth.GenerateToken()
	mux := NewServer(token, func() Status {
		return Status{Version: "dev", UptimeSeconds: 1, Push: "https://relay.example.com/push"}
	}, nil)
	req := httptest.NewRequest(http.MethodGet, "/status", nil)
	req.Header.Set("Authorization", "Bearer "+auth.EncodeToken(token))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	var got map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got["push"] != "https://relay.example.com/push" {
		t.Fatalf("push = %#v", got["push"])
	}
}

func TestStatus_IncludesRelayAndAllowsAppOrigin(t *testing.T) {
	token, err := auth.GenerateToken()
	if err != nil {
		t.Fatal(err)
	}
	mux := NewServer(token, func() Status {
		return Status{Version: "dev", Relay: "wss://relay.example.com", Blossom: "https://files.example.com"}
	}, nil)

	preflight := httptest.NewRequest(http.MethodOptions, "/status", nil)
	preflight.Header.Set("Origin", "https://ugolok.tech")
	preflightRec := httptest.NewRecorder()
	mux.ServeHTTP(preflightRec, preflight)
	if preflightRec.Code != http.StatusNoContent {
		t.Fatalf("preflight %d", preflightRec.Code)
	}
	if got := preflightRec.Header().Get("Access-Control-Allow-Origin"); got != "https://ugolok.tech" {
		t.Fatalf("ACAO %q", got)
	}

	req := httptest.NewRequest(http.MethodGet, "/status", nil)
	req.Header.Set("Origin", "https://localhost")
	req.Header.Set("Authorization", "Bearer "+auth.EncodeToken(token))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d", rec.Code)
	}
	if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "https://localhost" {
		t.Fatalf("ACAO %q", got)
	}
	var body Status
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Relay != "wss://relay.example.com" || body.Blossom != "https://files.example.com" {
		t.Fatalf("body %+v", body)
	}

	foreign := httptest.NewRequest(http.MethodGet, "/status", nil)
	foreign.Header.Set("Origin", "https://evil.example")
	foreign.Header.Set("Authorization", "Bearer "+auth.EncodeToken(token))
	foreignRec := httptest.NewRecorder()
	mux.ServeHTTP(foreignRec, foreign)
	if foreignRec.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatal("чужой origin не должен получить ACAO")
	}
}

func TestStatus_UnauthorizedWithoutToken(t *testing.T) {
	token, _ := auth.GenerateToken()
	mux := NewServer(token, func() Status { return Status{} }, nil)

	req := httptest.NewRequest(http.MethodGet, "/status", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", rec.Code)
	}
}

func TestStatus_UnknownPathReturns404(t *testing.T) {
	token, _ := auth.GenerateToken()
	mux := NewServer(token, func() Status { return Status{} }, nil)

	req := httptest.NewRequest(http.MethodGet, "/nonexistent", nil)
	req.Header.Set("Authorization", "Bearer "+auth.EncodeToken(token))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404, got %d", rec.Code)
	}
}

func TestTurnCredentials_AuthorizedRequestReturnsJSON(t *testing.T) {
	token, _ := auth.GenerateToken()
	want := turncreds.Credentials{Username: "123", Password: "abc", TTL: 43200, URIs: []string{"turn:1.2.3.4:3478"}}
	mux := NewServer(token, func() Status { return Status{} }, func() (turncreds.Credentials, error) {
		return want, nil
	})

	req := httptest.NewRequest(http.MethodGet, "/turn-credentials", nil)
	req.Header.Set("Authorization", "Bearer "+auth.EncodeToken(token))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d, body: %s", rec.Code, rec.Body.String())
	}
	var got turncreds.Credentials
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("response body is not valid JSON: %v (%s)", err, rec.Body.String())
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("expected %+v, got %+v", want, got)
	}
}

func TestTurnCredentials_UnauthorizedWithoutToken(t *testing.T) {
	token, _ := auth.GenerateToken()
	mux := NewServer(token, func() Status { return Status{} }, func() (turncreds.Credentials, error) {
		return turncreds.Credentials{}, nil
	})

	req := httptest.NewRequest(http.MethodGet, "/turn-credentials", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", rec.Code)
	}
}

func TestTurnCredentials_NilFnMeansNotConfigured(t *testing.T) {
	token, _ := auth.GenerateToken()
	mux := NewServer(token, func() Status { return Status{} }, nil)

	req := httptest.NewRequest(http.MethodGet, "/turn-credentials", nil)
	req.Header.Set("Authorization", "Bearer "+auth.EncodeToken(token))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusNotImplemented {
		t.Fatalf("expected 501 (TURN not configured — no --compose-dir/coturn), got %d", rec.Code)
	}
}

func TestTurnCredentials_FnErrorReturns500(t *testing.T) {
	token, _ := auth.GenerateToken()
	mux := NewServer(token, func() Status { return Status{} }, func() (turncreds.Credentials, error) {
		return turncreds.Credentials{}, errBoom
	})

	req := httptest.NewRequest(http.MethodGet, "/turn-credentials", nil)
	req.Header.Set("Authorization", "Bearer "+auth.EncodeToken(token))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500, got %d", rec.Code)
	}
}

func TestStatus_RelayAndBlossomRoundTrip(t *testing.T) {
	token, _ := auth.GenerateToken()
	mux := NewServer(token, func() Status {
		return Status{Version: "dev", Relay: "wss://relay.example.com", Blossom: "https://files.example.com"}
	}, nil)

	req := httptest.NewRequest(http.MethodGet, "/status", nil)
	req.Header.Set("Authorization", "Bearer "+auth.EncodeToken(token))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	var got map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got["relay"] != "wss://relay.example.com" || got["blossom"] != "https://files.example.com" {
		t.Fatalf("status body: %s", rec.Body.String())
	}
}

func TestStatus_OmitsEmptyRelayAndBlossom(t *testing.T) {
	token, _ := auth.GenerateToken()
	mux := NewServer(token, func() Status { return Status{Version: "dev"} }, nil)

	req := httptest.NewRequest(http.MethodGet, "/status", nil)
	req.Header.Set("Authorization", "Bearer "+auth.EncodeToken(token))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if strings.Contains(rec.Body.String(), "relay") || strings.Contains(rec.Body.String(), "blossom") {
		t.Fatalf("пустые адреса не должны попадать в JSON: %s", rec.Body.String())
	}
}

func TestTurnCredentials_CORS_SiteAndShells(t *testing.T) {
	token, _ := auth.GenerateToken()
	mux := NewServer(token, func() Status { return Status{} }, func() (turncreds.Credentials, error) {
		return turncreds.Credentials{Username: "u", Password: "p", TTL: 60, URIs: []string{"turn:203.0.113.5:3478?transport=udp"}}, nil
	})
	for _, origin := range []string{
		"https://ugolok.tech",
		"https://test.ugolok.tech",
		"https://localhost",
		"tauri://localhost",
		"http://tauri.localhost",
		"https://tauri.localhost",
	} {
		req := httptest.NewRequest(http.MethodOptions, "/turn-credentials", nil)
		req.Header.Set("Origin", origin)
		req.Header.Set("Access-Control-Request-Method", "GET")
		req.Header.Set("Access-Control-Request-Headers", "authorization")
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusNoContent {
			t.Fatalf("%s: OPTIONS = %d, хотим 204 без токена", origin, rec.Code)
		}
		if got := rec.Header().Get("Access-Control-Allow-Origin"); got != origin {
			t.Fatalf("%s: Allow-Origin = %q", origin, got)
		}
		allow := strings.ToLower(rec.Header().Get("Access-Control-Allow-Headers"))
		if !strings.Contains(allow, "authorization") {
			t.Fatalf("%s: Allow-Headers = %q", origin, allow)
		}

		get := httptest.NewRequest(http.MethodGet, "/turn-credentials", nil)
		get.Header.Set("Origin", origin)
		get.Header.Set("Authorization", "Bearer "+auth.EncodeToken(token))
		gotRec := httptest.NewRecorder()
		mux.ServeHTTP(gotRec, get)
		if gotRec.Code != http.StatusOK {
			t.Fatalf("%s: GET = %d", origin, gotRec.Code)
		}
		if got := gotRec.Header().Get("Access-Control-Allow-Origin"); got != origin {
			t.Fatalf("%s: GET Allow-Origin = %q", origin, got)
		}
	}
}

func TestTurnCredentials_CORS_UnknownOriginNotEchoed(t *testing.T) {
	token, _ := auth.GenerateToken()
	mux := NewServer(token, func() Status { return Status{} }, func() (turncreds.Credentials, error) {
		return turncreds.Credentials{Username: "u", Password: "p", TTL: 60, URIs: []string{"turn:1.2.3.4:3478"}}, nil
	})
	req := httptest.NewRequest(http.MethodGet, "/turn-credentials", nil)
	req.Header.Set("Origin", "https://evil.example")
	req.Header.Set("Authorization", "Bearer "+auth.EncodeToken(token))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "" {
		t.Fatalf("чужой origin не должен отражаться, получено %q", got)
	}
}

func TestStatus_CallsStatusFnEachRequest(t *testing.T) {
	token, _ := auth.GenerateToken()
	calls := 0
	mux := NewServer(token, func() Status {
		calls++
		return Status{Version: "dev", UptimeSeconds: int64(calls)}
	}, nil)

	for i := 1; i <= 3; i++ {
		req := httptest.NewRequest(http.MethodGet, "/status", nil)
		req.Header.Set("Authorization", "Bearer "+auth.EncodeToken(token))
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)

		var got Status
		json.Unmarshal(rec.Body.Bytes(), &got)
		if got.UptimeSeconds != int64(i) {
			t.Fatalf("call %d: expected UptimeSeconds=%d (fresh statusFn call), got %d", i, i, got.UptimeSeconds)
		}
	}
	if calls != 3 {
		t.Fatalf("expected statusFn called exactly 3 times, got %d", calls)
	}
}
