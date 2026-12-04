package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"ugolok.tech/agent/internal/auth"
	"ugolok.tech/agent/internal/httpapi"
	"ugolok.tech/agent/internal/render"
	"ugolok.tech/agent/internal/turncreds"
)

func TestSelfHostTurnSecretIsHexCoturnReads(t *testing.T) {
	path := filepath.Join(t.TempDir(), "turn-secret.hex")
	raw, err := auth.LoadOrCreateToken(path)
	if err != nil {
		t.Fatal(err)
	}
	file, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	secret := selfHostTurnSecret(raw)
	if string(file) != secret {
		t.Fatal("turn-secret.hex и ключ HMAC разошлись")
	}

	now := time.Unix(1_700_000_000, 0)
	good := mintSelfHostTurn(secret, time.Hour, now, nil)
	rawMint := turncreds.Mint(raw, time.Hour, now, nil)
	if good.Username != rawMint.Username {
		t.Fatal("username зависит от срока, не от ключа")
	}
	if good.Password == rawMint.Password {
		t.Fatal("hex-строка и сырые байты дали один пароль, регрессию не поймать")
	}
}

func TestRenderedCoturnSecretIsMintKey(t *testing.T) {
	raw, err := auth.GenerateToken()
	if err != nil {
		t.Fatal(err)
	}
	secret := selfHostTurnSecret(raw)
	out := t.TempDir()
	err = render.RenderAll(filepath.Join("..", "..", "compose"), out, render.Config{
		RelayDomain:    "relay.example",
		RelayName:      "ugolok-relay",
		BlossomDomain:  "blossom.example",
		TurnSecret:     secret,
		TurnRealm:      "ugolok.local",
		TurnExternalIP: "127.0.0.1",
	})
	if err != nil {
		t.Fatal(err)
	}
	body, err := os.ReadFile(filepath.Join(out, "coturn.conf"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(body), "static-auth-secret="+secret+"\n") {
		t.Fatal("в coturn.conf нет той же строки, которой подписывается Mint")
	}
}

func TestMainDoesNotMintRawTurnSecret(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(src), "turncreds.Mint(turnSecret") {
		t.Fatal("Mint вызван с сырыми байтами turnSecret")
	}
}

func TestTurnCredentialsAllocateAcceptedByCoturn(t *testing.T) {
	turnserver, err := exec.LookPath("turnserver")
	if err != nil {
		t.Skip("turnserver не установлен")
	}
	uclient, err := exec.LookPath("turnutils_uclient")
	if err != nil {
		t.Skip("turnutils_uclient не установлен")
	}

	path := filepath.Join(t.TempDir(), "turn-secret.hex")
	raw, err := auth.LoadOrCreateToken(path)
	if err != nil {
		t.Fatal(err)
	}
	secret := selfHostTurnSecret(raw)
	port := freeTCPPort(t)
	minPort := 45000 + (os.Getpid()%1500)*10
	maxPort := minPort + 7
	startTestCoturn(t, turnserver, secret, port, minPort, maxPort)

	now := time.Now().UTC().Truncate(time.Second)
	ttl := 12 * time.Hour
	uris := []string{
		"turn:127.0.0.1:" + strconv.Itoa(port) + "?transport=udp",
		"turn:127.0.0.1:" + strconv.Itoa(port) + "?transport=tcp",
	}
	apiToken, err := auth.GenerateToken()
	if err != nil {
		t.Fatal(err)
	}
	mux := httpapi.NewServer(apiToken, func() httpapi.Status { return httpapi.Status{} }, func() (turncreds.Credentials, error) {
		return mintSelfHostTurn(secret, ttl, now, uris), nil
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	creds := getTurnCredentials(t, srv, apiToken)
	if creds.Username == "" || creds.Password == "" {
		t.Fatal("пустые креды")
	}
	if len(creds.URIs) != 2 {
		t.Fatalf("uris: %v", creds.URIs)
	}

	goodOut := runAllocate(t, uclient, port, creds.Username, creds.Password, false)
	if !allocateSucceeded(goodOut) {
		t.Fatalf("coturn не принял креды /turn-credentials\n%s", tail(goodOut, 20))
	}

	// TCP — другой 5-tuple: UDP-аллокация ещё жива и на повтор даёт 437.
	// Тот же hex-ключ по TCP должен пройти, сырой ключ — нет.
	tcpCreds := mintSelfHostTurn(secret, ttl, now.Add(time.Minute), nil)
	tcpOut := runAllocate(t, uclient, port, tcpCreds.Username, tcpCreds.Password, true)
	if !allocateSucceeded(tcpOut) {
		t.Fatalf("hex-ключ по TCP не прошёл Allocate\n%s", tail(tcpOut, 20))
	}
	rawCreds := turncreds.Mint(raw, ttl, now.Add(time.Hour), nil)
	badOut := runAllocate(t, uclient, port, rawCreds.Username, rawCreds.Password, true)
	if !allocateRejected(badOut) {
		t.Fatalf("сырой ключ не отвергнут\n%s", tail(badOut, 20))
	}
}

func startTestCoturn(t *testing.T, turnserver, secret string, port, minPort, maxPort int) {
	t.Helper()
	dir := t.TempDir()
	confPath := filepath.Join(dir, "turnserver.conf")
	conf := strings.Join([]string{
		"listening-ip=127.0.0.1",
		"relay-ip=127.0.0.1",
		"external-ip=127.0.0.1",
		"listening-port=" + strconv.Itoa(port),
		"min-port=" + strconv.Itoa(minPort),
		"max-port=" + strconv.Itoa(maxPort),
		"use-auth-secret",
		"static-auth-secret=" + secret,
		"realm=ugolok.local",
		"no-tls",
		"pidfile=" + filepath.Join(dir, "turn.pid"),
		"no-stdout-log",
		"",
	}, "\n")
	if err := os.WriteFile(confPath, []byte(conf), 0o600); err != nil {
		t.Fatal(err)
	}

	cmd := exec.Command(turnserver, "-c", confPath)
	cmd.Stdout = io.Discard
	cmd.Stderr = io.Discard
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		_, _ = cmd.Process.Wait()
	})

	addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
	deadline := time.Now().Add(5 * time.Second)
	for {
		conn, err := net.DialTimeout("tcp", addr, 200*time.Millisecond)
		if err == nil {
			conn.Close()
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("coturn не слушает %s: %v", addr, err)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

type lockedBuf struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuf) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuf) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func getTurnCredentials(t *testing.T, srv *httptest.Server, apiToken []byte) turncreds.Credentials {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, srv.URL+"/turn-credentials", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+auth.EncodeToken(apiToken))
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("статус %d", resp.StatusCode)
	}
	var creds turncreds.Credentials
	if err := json.NewDecoder(resp.Body).Decode(&creds); err != nil {
		t.Fatal(err)
	}
	return creds
}

func runAllocate(t *testing.T, uclient string, port int, user, pass string, tcp bool) string {
	t.Helper()
	args := []string{
		"-v",
		"-Y", "alloc",
		"-u", user,
		"-w", pass,
		"-p", strconv.Itoa(port),
		"-m", "1",
		"-n", "1",
		"-c",
		"-e", "127.0.0.1",
		"-L", "127.0.0.1",
	}
	if tcp {
		args = append(args, "-t")
	}
	args = append(args, "127.0.0.1")
	cmd := exec.Command(uclient, args...)
	var output lockedBuf
	cmd.Stdout = &output
	cmd.Stderr = &output
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	waited := make(chan error, 1)
	go func() { waited <- cmd.Wait() }()
	select {
	case <-waited:
	case <-time.After(5 * time.Second):
		_ = cmd.Process.Kill()
		<-waited
	}
	return output.String()
}

func allocateSucceeded(out string) bool {
	return allocations(out) == 1
}

func allocateRejected(out string) bool {
	if allocateSucceeded(out) {
		return false
	}
	return allocations(out) == 0 || strings.Contains(out, "401") || strings.Contains(out, "Cannot complete Allocation")
}

func tail(s string, n int) string {
	lines := strings.Split(s, "\n")
	if len(lines) <= n {
		return s
	}
	return strings.Join(lines[len(lines)-n:], "\n")
}

func allocations(out string) int {
	const key = "total_allocations="
	i := strings.LastIndex(out, key)
	if i < 0 {
		return -1
	}
	n := 0
	sawDigit := false
	for _, c := range out[i+len(key):] {
		if c < '0' || c > '9' {
			break
		}
		sawDigit = true
		n = n*10 + int(c-'0')
	}
	if !sawDigit {
		return -1
	}
	return n
}

func freeTCPPort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	ln.Close()
	return port
}
