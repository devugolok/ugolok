// push-bridge-server — мост между relay (путь записи strfry, П0.3 решение Б)
// и ntfy. ТЗ: PROCESS-DOCS/NATIVE-APPS/TZ-PUSH-ANDROID.md, П1.2.
//
// Два входа:
//   - /push/register (POST/PUT/DELETE) — наружу через Caddy, NIP-98 (ИП4).
//   - /internal/event (POST) — только от плагина strfry на этом хосте,
//     Bearer-токен (agent/internal/auth, тот же примитив, что и остальной код).
//   - /push/webhook, /push/webhook/test — канал «вебхук» (ТЗ notify-webhook),
//     только при PUSH_WEBHOOK_ENABLED=1 (аварийный выключатель, по умолчанию выкл.).
//
// Каналы независимы: ntfy (PUSH_NTFY_*) и/или вебхук. Нужен хотя бы один.
//
// Секреты и адреса живут в переменных окружения — тот же паттерн, что у
// turncreds-server (agent/cmd/turncreds-server/main.go): деплой кладёт их в
// gitignored .env файл, здесь — только чтение и валидация на старте.
package main

import (
	"context"
	"encoding/json"
	"log"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"ugolok.tech/agent/internal/auth"
	"ugolok.tech/agent/internal/pushbridge"
)

const defaultListenAddr = "0.0.0.0:8091"
const defaultDBPath = "/app/data/push.db"
const defaultHourlyCap = 60

func main() {
	dbPath := os.Getenv("PUSH_DB_PATH")
	if dbPath == "" {
		dbPath = defaultDBPath
	}

	internalTokenHex := os.Getenv("PUSH_INTERNAL_TOKEN")
	if internalTokenHex == "" {
		log.Fatal("push-bridge-server: PUSH_INTERNAL_TOKEN пуст — процесс не стартует")
	}
	internalToken, err := auth.DecodeToken(internalTokenHex)
	if err != nil {
		log.Fatalf("push-bridge-server: PUSH_INTERNAL_TOKEN некорректен: %v", err)
	}

	ntfyBaseURL := os.Getenv("PUSH_NTFY_BASE_URL")
	ntfyToken := os.Getenv("PUSH_NTFY_TOKEN")
	if (ntfyBaseURL == "") != (ntfyToken == "") {
		log.Fatal("push-bridge-server: PUSH_NTFY_BASE_URL и PUSH_NTFY_TOKEN задаются только вместе — процесс не стартует")
	}
	webhooksEnabled := os.Getenv("PUSH_WEBHOOK_ENABLED") == "1"
	if ntfyBaseURL == "" && !webhooksEnabled {
		log.Fatal("push-bridge-server: нет ни ntfy (PUSH_NTFY_*), ни вебхуков (PUSH_WEBHOOK_ENABLED=1) — процесс не стартует")
	}

	registerURL := os.Getenv("PUSH_REGISTER_URL")
	if registerURL == "" {
		log.Fatal("push-bridge-server: PUSH_REGISTER_URL пуст (внешний URL для сверки тега u NIP-98) — процесс не стартует")
	}
	publicTopicPrefix := os.Getenv("PUSH_PUBLIC_TOPIC_PREFIX")
	if publicTopicPrefix == "" {
		log.Fatal("push-bridge-server: PUSH_PUBLIC_TOPIC_PREFIX пуст — процесс не стартует")
	}

	hourlyCap := defaultHourlyCap
	if raw := os.Getenv("PUSH_HOURLY_CAP"); raw != "" {
		v, err := strconv.Atoi(raw)
		if err != nil {
			log.Fatalf("push-bridge-server: PUSH_HOURLY_CAP=%q некорректен: %v", raw, err)
		}
		hourlyCap = v
	}

	addr := os.Getenv("PUSH_LISTEN")
	if addr == "" {
		addr = defaultListenAddr
	}

	// Встроенные адреса сайта и оболочки. PUSH_CORS_ORIGINS добавляет свои,
	// но не заменяет список: иначе строка «только сайт» (так и лежит на
	// острове) выкидывает https://localhost, и Android не может
	// зарегистрироваться. См. handleRegister (pushbridge/server.go).
	allowedOrigins := corsAllowList(os.Getenv("PUSH_CORS_ORIGINS"))

	store, err := pushbridge.OpenStore(dbPath)
	if err != nil {
		log.Fatalf("push-bridge-server: %v", err)
	}
	defer store.Close()

	coalescer := pushbridge.NewCoalescer(hourlyCap)
	var publisher *pushbridge.NtfyPublisher
	if ntfyBaseURL != "" {
		publisher = pushbridge.NewNtfyPublisher(ntfyBaseURL, ntfyToken)
	} else {
		log.Printf("push-bridge-server: ntfy не настроен — только вебхуки")
	}
	srv := pushbridge.NewServer(store, coalescer, publisher, internalToken, registerURL, publicTopicPrefix, allowedOrigins)

	var webhooks *pushbridge.WebhookService
	if webhooksEnabled {
		webhooks = setupWebhooks(store, srv, registerURL, allowedOrigins)
	} else {
		log.Printf("push-bridge-server: вебхуки выключены (PUSH_WEBHOOK_ENABLED≠1)")
	}

	go expireLoop(store, webhooks)

	httpServer := &http.Server{
		Addr:              addr,
		Handler:           srv.Routes(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	log.Printf("push-bridge-server: слушаю %s", addr)
	if err := httpServer.ListenAndServe(); err != nil {
		log.Fatalf("push-bridge-server: %v", err)
	}
}

// expireLoop — «истёкшие удаляются» (ТЗ П1.2). Раз в час достаточно: TTL
// регистрации — 30 дней, отставание на порядок меньше TTL не имеет значения.
func expireLoop(store *pushbridge.Store, webhooks *pushbridge.WebhookService) {
	ticker := time.NewTicker(time.Hour)
	defer ticker.Stop()
	for range ticker.C {
		if webhooks != nil {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			webhooks.Maintain(ctx, time.Now())
			cancel()
		}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		n, err := store.DeleteExpired(ctx, time.Now())
		cancel()
		if err != nil {
			log.Printf("push-bridge-server: очистка истёкших регистраций: %v", err)
			continue
		}
		if n > 0 {
			log.Printf("push-bridge-server: удалено истёкших регистраций: %d", n)
		}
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

// builtInCORSOrigins — адреса, без которых регистрация push ломается.
// https://localhost — оболочка Android (capacitor.config.json: scheme https,
// hostname localhost). Остальные — сайт и Tauri.
func builtInCORSOrigins() map[string]bool {
	return map[string]bool{
		"https://ugolok.tech":      true,
		"https://test.ugolok.tech": true,
		"tauri://localhost":        true,
		"http://tauri.localhost":   true,
		"https://tauri.localhost":  true,
		"https://localhost":        true,
	}
}

// corsAllowList — встроенные адреса плюс то, что оператор дописал в
// PUSH_CORS_ORIGINS. Пустая переменная оставляет только встроенные.
func corsAllowList(raw string) map[string]bool {
	out := builtInCORSOrigins()
	for origin := range parseOrigins(raw) {
		out[origin] = true
	}
	return out
}

// setupWebhooks — переменные канала «вебхук» (deploy/island/push-bridge.env.example):
//
//	PUSH_WEBHOOK_KEY            — 64 hex, ключ шифрования url/секрета/self-ключа в БД (обязателен)
//	PUSH_WEBHOOK_URL            — внешний URL /push/webhook для тега u NIP-98
//	                              (по умолчанию выводится из PUSH_REGISTER_URL)
//	PUSH_WEBHOOK_ALLOW_HOSTS    — если задан, доставлять только на эти хосты (через запятую, суффиксы)
//	PUSH_WEBHOOK_DENY_HOSTS     — запрещённые хосты. Хост моста запрещён всегда; без
//	                              переменной запрещён и его родительский домен
//	                              (relay.ugolok.tech → ugolok.tech и все поддомены)
//	PUSH_WEBHOOK_GLOBAL_PER_MIN — общий потолок доставок острова в минуту (120)
//	PUSH_WEBHOOK_HOURLY_CAP     — потолок доставок на аккаунт в час (60)
//	PUSH_WHITELIST_PATH         — whitelist.json relay: регистрировать вебхук могут
//	                              только писатели (["*"] или отсутствие переменной — все)
//	PUSH_INSTANCE_NAME          — поле instance в теле доставки (по умолчанию хост моста)
func setupWebhooks(store *pushbridge.Store, srv *pushbridge.Server, registerURL string, origins map[string]bool) *pushbridge.WebhookService {
	sealer, err := pushbridge.NewSealer(os.Getenv("PUSH_WEBHOOK_KEY"))
	if err != nil {
		log.Fatalf("push-bridge-server: %v", err)
	}
	webhookURL := os.Getenv("PUSH_WEBHOOK_URL")
	if webhookURL == "" {
		webhookURL = strings.TrimSuffix(strings.TrimRight(registerURL, "/"), "/register") + "/webhook"
	}
	bridgeHost := ""
	if u, err := url.Parse(registerURL); err == nil {
		bridgeHost = strings.ToLower(u.Hostname())
	}
	if bridgeHost == "" {
		log.Fatal("push-bridge-server: из PUSH_REGISTER_URL не извлекается хост — процесс не стартует")
	}
	policy := pushbridge.URLPolicy{
		AllowHosts: splitList(os.Getenv("PUSH_WEBHOOK_ALLOW_HOSTS")),
	}
	if raw := os.Getenv("PUSH_WEBHOOK_DENY_HOSTS"); raw != "" {
		// Явный список заменяет запрет родительского домена (если приёмник
		// владельца живёт на соседнем поддомене), но не запрет хоста моста.
		policy.DenyHosts = append(selfHosts(bridgeHost)[:1], splitList(raw)...)
	} else {
		policy.DenyHosts = selfHosts(bridgeHost)
	}
	opt := pushbridge.DefaultWebhookOptions()
	opt.GlobalPerMinute = envInt("PUSH_WEBHOOK_GLOBAL_PER_MIN", opt.GlobalPerMinute)
	opt.HourlyCap = envInt("PUSH_WEBHOOK_HOURLY_CAP", opt.HourlyCap)
	opt.Instance = os.Getenv("PUSH_INSTANCE_NAME")
	if opt.Instance == "" {
		opt.Instance = bridgeHost
	}
	svc := pushbridge.NewWebhookService(store.Webhooks(sealer), opt)
	api := pushbridge.NewWebhookAPI(svc, pushbridge.WebhookAPIConfig{
		BaseURL:        webhookURL,
		Policy:         policy,
		Writers:        writersFromFile(os.Getenv("PUSH_WHITELIST_PATH")),
		AllowedOrigins: origins,
	})
	srv.EnableWebhooks(svc, api)
	log.Printf("push-bridge-server: вебхуки включены (%s)", webhookURL)
	return svc
}

// selfHosts — хост моста и его родительский домен (relay.ugolok.tech →
// ugolok.tech): доставка «на себя» — классический путь SSRF.
func selfHosts(host string) []string {
	if host == "" {
		return nil
	}
	out := []string{host}
	if parts := strings.Split(host, "."); len(parts) > 2 {
		out = append(out, strings.Join(parts[len(parts)-2:], "."))
	}
	return out
}

func splitList(raw string) []string {
	var out []string
	for _, v := range strings.Split(raw, ",") {
		if v = strings.TrimSpace(v); v != "" {
			out = append(out, v)
		}
	}
	return out
}

func envInt(name string, def int) int {
	raw := os.Getenv(name)
	if raw == "" {
		return def
	}
	v, err := strconv.Atoi(raw)
	if err != nil || v < 0 {
		log.Fatalf("push-bridge-server: %s=%q некорректен", name, raw)
	}
	return v
}

// writersFromFile — whitelist.json перечитывается на каждый запрос (как в
// плагине strfry): правка без перезапуска. Нет файла/переменной — пускаем всех.
func writersFromFile(path string) func(string) bool {
	if path == "" {
		return nil
	}
	return func(pubkey string) bool {
		raw, err := os.ReadFile(path)
		if err != nil {
			log.Printf("push-bridge-server: whitelist недоступен, отказ: %v", err)
			return false
		}
		var list []string
		if err := json.Unmarshal(raw, &list); err != nil {
			log.Printf("push-bridge-server: whitelist не JSON, отказ: %v", err)
			return false
		}
		pubkey = strings.ToLower(pubkey)
		for _, v := range list {
			v = strings.ToLower(strings.TrimSpace(v))
			if v == "*" || v == pubkey {
				return true
			}
		}
		return false
	}
}
