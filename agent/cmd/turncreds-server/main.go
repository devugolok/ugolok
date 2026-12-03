// turncreds-server — HTTP-сервис выдачи временных TURN-кредов для
// официального клиента (ugolok.tech / test.ugolok.tech). Не путать с
// /turn-credentials в agent/internal/httpapi — тот приватный, Bearer-token,
// для сопряжённого self-hosted агента в LAN.
//
// GET требует NIP-98 (kind 27235): тег u — публичный URL запроса, тег method
// GET. OPTIONS (preflight) идёт без подписи. Лимит 30/час на IP считается
// только после успешной подписи, чтобы 401 не сжигал ведро.
// Бинарь на VPS не выкатывать, пока живой веб-клиент не шлёт этот заголовок:
// иначе звонки упадут на STUN.
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"ugolok.tech/agent/internal/pushbridge"
	"ugolok.tech/agent/internal/turncreds"
)

// defaultListenAddr — внутри контейнера, НЕ 127.0.0.1: изоляция на localhost
// хоста уже даёт docker-compose.yml (порты "127.0.0.1:8090:8090") — трафик
// снаружи VPS так и не попадёт. Если слушать буквально 127.0.0.1 ЗДЕСЬ, это
// loopback ВНУТРИ контейнера — проброс портов Docker подключается к общему
// сетевому интерфейсу контейнера, не к его собственному loopback, и не
// достучится вовсе. Живая проверка (прод): контейнер запускался и слушал,
// Caddy получал 502 с пустым телом — connection refused до самого процесса.
const (
	defaultListenAddr = "0.0.0.0:8090"
	defaultTTLSeconds = 3600
	rateLimitPerHour  = 30
)

// wireResponse — контракт эндпоинта (TZ-cicd-hardening, этап 6.2). Поле
// "credential" (не "password", как в turncreds.Credentials.Password) —
// имя, ожидаемое RTCIceServer на клиенте.
//
// Отступление от буквального текста ТЗ: там пример username — "<expiry>:ugolok"
// (суффикс с именем пользователя). turncreds.Mint (переиспользуется как есть,
// без изменений — см. "Что НЕ делать" в ТЗ) считает HMAC над username БЕЗ
// суффикса; добавить ":ugolok" здесь означало бы разойтись с тем, что подписано,
// и coturn отверг бы креды. coturn's use-auth-secret не требует конкретного
// формата username сверх ведущего unix-timestamp — голый timestamp валиден.
type wireResponse struct {
	Username   string   `json:"username"`
	Credential string   `json:"credential"`
	TTL        int64    `json:"ttl"`
	URIs       []string `json:"uris"`
}

type rateLimiter struct {
	mu        sync.Mutex
	perHour   int
	buckets   map[string]*bucket
	lastSweep time.Time
}

type bucket struct {
	windowStart time.Time
	count       int
}

func newRateLimiter(perHour int) *rateLimiter {
	return &rateLimiter{perHour: perHour, buckets: make(map[string]*bucket)}
}

// allow — фиксированное часовое окно на IP (не скользящее) — простой
// счётчик in-memory, без внешних зависимостей (redis и т.п. — не нужны для
// 30 запросов в час на IP).
//
// AUDIT-EGOROD G3: устаревшие ведра раньше не удалялись никогда (рост памяти
// пропорционально числу когда-либо приходивших IP — тривиальный способ раздуть
// процесс с диапазона адресов). Теперь раз в окно вычищаются просроченные.
func (r *rateLimiter) allow(ip string, now time.Time) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if now.Sub(r.lastSweep) >= time.Hour {
		for k, b := range r.buckets {
			if now.Sub(b.windowStart) >= time.Hour {
				delete(r.buckets, k)
			}
		}
		r.lastSweep = now
	}
	b, ok := r.buckets[ip]
	if !ok || now.Sub(b.windowStart) >= time.Hour {
		r.buckets[ip] = &bucket{windowStart: now, count: 1}
		return true
	}
	if b.count >= r.perHour {
		return false
	}
	b.count++
	return true
}

// clientIP — AUDIT-EGOROD G3. Сервис стоит ЗА Caddy (127.0.0.1) и docker-мостом:
// r.RemoteAddr всегда адрес прокси, поэтому раньше ведро лимита было ОДНО на
// всех посетителей — 31-й запрос в час от кого угодно лишал TURN-кредов всех
// остальных (и это же тривиальный DoS звонков). Реальный клиент берётся из
// X-Forwarded-For, но ТОЛЬКО если соединение пришло от доверенного прокси
// (loopback/приватный адрес): иначе заголовок подделывается клиентом. Из
// заголовка берётся ПОСЛЕДНЯЯ запись — её дописал наш Caddy, всё левее могло
// прийти от клиента. IPv6 группируется по /64: один хост получает /64 целиком
// и иначе обходил бы лимит сменой адреса.
func clientIP(r *http.Request) string {
	peer := r.RemoteAddr
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		peer = host
	}
	ip := net.ParseIP(peer)
	if ip != nil && (ip.IsLoopback() || ip.IsPrivate()) {
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			parts := strings.Split(xff, ",")
			if fwd := net.ParseIP(strings.TrimSpace(parts[len(parts)-1])); fwd != nil {
				ip = fwd
			}
		}
	}
	if ip == nil {
		return peer
	}
	if v4 := ip.To4(); v4 != nil {
		return v4.String()
	}
	return ip.Mask(net.CIDRMask(64, 128)).String()
}

// TZ-recovery-policy.md §8 — turns:443 (TURN поверх TLS, порт 443) НЕ входит
// в список по умолчанию: coturn.conf.example задел под него держит
// закомментированным — реальный VPS пока не демультиплексирует 443 между
// Caddy (HTTPS) и coturn (TURNS), выдать этот URI сейчас значило бы
// разослать клиентам заведомо неработающий кандидат. Когда VPS-сторона
// будет готова (см. коммент в coturn.conf.example), добавить URI можно БЕЗ
// пересборки — через TURN_URIS (переопределяет этот список целиком, см. main()).
// Публичный URL, каким его подписывает клиент (NIP-98, тег u). За Caddy
// схема берётся из X-Forwarded-Proto, и только если сосед — наш прокси.
func publicURL(r *http.Request) string {
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	peer := r.RemoteAddr
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		peer = host
	}
	if ip := net.ParseIP(peer); ip != nil && (ip.IsLoopback() || ip.IsPrivate()) {
		if proto := strings.TrimSpace(strings.Split(r.Header.Get("X-Forwarded-Proto"), ",")[0]); proto == "https" || proto == "http" {
			scheme = proto
		}
	}
	return scheme + "://" + r.Host + r.URL.RequestURI()
}

// unauthorizedLog — журнал причин 401 (2026-10-20: 401 шли, а кто и почему — не видно).
// Пишем причину, Origin, User-Agent, адрес /24 (как журнал Caddy), для url-mismatch —
// ожидаемый и подписанный URL. Никогда — заголовок Authorization и учётки TURN.
// Не больше unauthorizedLogPerMinute строк в минуту: поток мусорных запросов не забьёт журнал.
const unauthorizedLogPerMinute = 60

var unauthorizedLog = struct {
	sync.Mutex
	windowStart time.Time
	count       int
	dropped     int
	logf        func(format string, args ...any)
	now         func() time.Time
}{logf: log.Printf, now: time.Now}

func maskIP(ip string) string {
	parsed := net.ParseIP(ip)
	if parsed == nil {
		return "?"
	}
	if v4 := parsed.To4(); v4 != nil {
		return v4.Mask(net.CIDRMask(24, 32)).String() + "/24"
	}
	return parsed.Mask(net.CIDRMask(56, 128)).String() + "/56"
}

func clip(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}

func logUnauthorized(r *http.Request, err error) {
	l := &unauthorizedLog
	l.Lock()
	defer l.Unlock()
	now := l.now()
	if now.Sub(l.windowStart) >= time.Minute {
		if l.dropped > 0 {
			l.logf("turncreds-server: 401 — ещё %d строк за прошлую минуту пропущено", l.dropped)
		}
		l.windowStart = now
		l.count = 0
		l.dropped = 0
	}
	if l.count >= unauthorizedLogPerMinute {
		l.dropped++
		return
	}
	l.count++
	reason := pushbridge.NIP98Reason(err)
	extra := ""
	var nerr *pushbridge.NIP98Error
	if errors.As(err, &nerr) && nerr.Reason == pushbridge.NIP98ReasonURLMismatch {
		extra = fmt.Sprintf(" expected=%q signed=%q", clip(publicURL(r), 200), clip(nerr.SignedURL, 200))
	}
	l.logf("turncreds-server: 401 reason=%s origin=%q ua=%q ip=%s%s",
		reason, clip(r.Header.Get("Origin"), 100), clip(r.Header.Get("User-Agent"), 200), maskIP(clientIP(r)), extra)
}

func defaultURIs() []string {
	return []string{
		"turn:ugolok.tech:3478?transport=udp",
		"turn:ugolok.tech:3478?transport=tcp",
	}
}

func parseOrigins(raw string) map[string]bool {
	out := map[string]bool{}
	for _, o := range strings.Split(raw, ",") {
		o = strings.TrimSpace(o)
		if o != "" {
			out[o] = true
		}
	}
	return out
}

func newHandler(secret []byte, ttl time.Duration, uris []string, allowedOrigins map[string]bool, limiter *rateLimiter) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if origin != "" && allowedOrigins[origin] {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
		}
		w.Header().Set("Cache-Control", "no-store")

		if r.Method == http.MethodOptions {
			w.Header().Set("Access-Control-Allow-Methods", "GET, OPTIONS")
			// Нативные клиенты (https://localhost, tauri://localhost) ходят сюда
			// кросс-доменно, а заголовок Authorization (NIP-98) делает запрос
			// «непростым»: без Allow-Headers WebView рвёт preflight, fetch падает,
			// и звонок остаётся на STUN без TURN.
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
			w.Header().Set("Access-Control-Max-Age", "600")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.Method != http.MethodGet {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}

		if _, err := pushbridge.VerifyNIP98(r, publicURL(r)); err != nil {
			logUnauthorized(r, err)
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}

		if !limiter.allow(clientIP(r), time.Now()) {
			http.Error(w, "rate limit exceeded", http.StatusTooManyRequests)
			return
		}

		creds := turncreds.Mint(secret, ttl, time.Now(), uris)
		resp := wireResponse{
			Username:   creds.Username,
			Credential: creds.Password,
			TTL:        creds.TTL,
			URIs:       creds.URIs,
		}
		w.Header().Set("Content-Type", "application/json")
		if err := json.NewEncoder(w).Encode(resp); err != nil {
			log.Printf("turncreds-server: ошибка записи ответа: %v", err)
		}
	}
}

func main() {
	secret := os.Getenv("TURN_STATIC_AUTH_SECRET")
	if secret == "" {
		log.Fatal("turncreds-server: TURN_STATIC_AUTH_SECRET пуст — процесс не стартует")
	}

	ttlSeconds := defaultTTLSeconds
	if raw := os.Getenv("TURN_CREDENTIALS_TTL_SECONDS"); raw != "" {
		v, err := strconv.Atoi(raw)
		if err != nil || v <= 0 {
			log.Fatalf("turncreds-server: TURN_CREDENTIALS_TTL_SECONDS=%q некорректен", raw)
		}
		ttlSeconds = v
	}

	uris := defaultURIs()
	if raw := os.Getenv("TURN_URIS"); raw != "" {
		uris = strings.Split(raw, ",")
	}

	// Э3 ТЗ-NATIVE-APPS, найдено живьём (владелец, Mac mini, 2026-09-27) —
	// нативная оболочка грузит страницу не с ugolok.tech, а со своего
	// внутреннего origin (tauri://localhost на macOS/Linux, http://
	// tauri.localhost на Windows WebView2 — https:// добавлен на всякий
	// случай, наблюдалась путаница именно вокруг http/https для Windows).
	// Без этого CORS отклонял ЛЮБОЙ Fetch с нативного клиента к этому
	// эндпоинту — звонок падал на этапе получения TURN-кредов ещё до
	// попытки установить соединение.
	allowedOrigins := map[string]bool{
		"https://ugolok.tech":      true,
		"https://test.ugolok.tech": true,
		"tauri://localhost":        true,
		"http://tauri.localhost":   true,
		"https://tauri.localhost":  true,
		// Э4 — Capacitor/Android грузит страницу с capacitor.config.json's
		// androidScheme:"https"+hostname:"localhost" — тот же принцип, что
		// у Tauri выше (страница не с ugolok.tech, свой фиксированный origin).
		"https://localhost": true,
		// Capacitor на iOS — своя схема вместо https.
		"capacitor://localhost": true,
	}
	if raw := os.Getenv("TURN_CORS_ORIGINS"); raw != "" {
		allowedOrigins = parseOrigins(raw)
	}

	addr := os.Getenv("TURN_CREDS_LISTEN")
	if addr == "" {
		addr = defaultListenAddr
	}

	limiter := newRateLimiter(rateLimitPerHour)
	handler := newHandler([]byte(secret), time.Duration(ttlSeconds)*time.Second, uris, allowedOrigins, limiter)

	mux := http.NewServeMux()
	// Оба пути — контракт сервиса сам по себе (этап 6.2 ТЗ) — "/turn-credentials";
	// Caddy (этап 6.3 ТЗ) проксирует "/api/turn-credentials" директивой `handle`
	// (путь при этом НЕ переписывается, в отличие от `handle_path`) — сервис
	// обязан отвечать на оба, иначе один из двух слоёв ТЗ не работает.
	mux.HandleFunc("/turn-credentials", handler)
	mux.HandleFunc("/api/turn-credentials", handler)

	log.Printf("turncreds-server: слушаю %s", addr)
	// Таймауты — AUDIT-EGOROD G3: голый http.ListenAndServe без них позволял
	// держать соединения открытыми бесконечно (slowloris) на публичном эндпоинте.
	srv := &http.Server{
		Addr:              addr,
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    8 << 10,
	}
	log.Fatal(srv.ListenAndServe())
}
