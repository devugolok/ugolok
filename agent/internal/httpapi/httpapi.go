package httpapi

import (
	"encoding/json"
	"net/http"
	"strings"

	"ugolok.tech/agent/internal/auth"
	"ugolok.tech/agent/internal/orchestrator"
	"ugolok.tech/agent/internal/turncreds"
)

type Status struct {
	Version       string                       `json:"version"`
	UptimeSeconds int64                        `json:"uptimeSeconds"`
	Services      []orchestrator.ServiceStatus `json:"services"`
	// Relay и Blossom — полные URL инстанса. Пустые, если домены не заданы:
	// клиент тогда не угадывает их из host:8443.
	Relay   string `json:"relay,omitempty"`
	Blossom string `json:"blossom,omitempty"`
	// Push — базовый URL своего моста (https://<relay-домен>/push).
	// Пусто, если агент запущен без домена relay: клиент не угадывает адрес.
	Push string `json:"push,omitempty"`
}

// PushURL — внешний адрес моста этого инстанса. Только из домена relay,
// не из host:port агента.
func PushURL(relayDomain string) string {
	domain := strings.TrimSpace(relayDomain)
	if domain == "" || strings.ContainsAny(domain, "/ \t?#\\:") || strings.Contains(domain, "://") {
		return ""
	}
	return "https://" + domain + "/push"
}

// turnCredsFn — nil, если у этого агента нет TURN (запущен без --compose-dir,
// coturn не поднят) — /turn-credentials тогда честно отвечает 501, не 404
// (маршрут СУЩЕСТВУЕТ, просто не сконфигурирован для этого инстанса).
func NewServer(token []byte, statusFn func() Status, turnCredsFn func() (turncreds.Credentials, error)) http.Handler {
	mux := http.NewServeMux()

	statusHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		status := statusFn()
		jsonData, err := json.Marshal(status)
		if err != nil {
			http.Error(w, "internal server error", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Write(jsonData)
	})

	turnCredsHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if turnCredsFn == nil {
			http.Error(w, "TURN не сконфигурирован для этого агента", http.StatusNotImplemented)
			return
		}
		creds, err := turnCredsFn()
		if err != nil {
			http.Error(w, "internal server error", http.StatusInternalServerError)
			return
		}
		jsonData, err := json.Marshal(creds)
		if err != nil {
			http.Error(w, "internal server error", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Write(jsonData)
	})

	// Сайт и оболочки ходят на агент с другого origin. Authorization делает
	// запрос непростым: без этих заголовков preflight рвётся и веб получает
	// «Failed to fetch», хотя токен пейринга верный.
	mux.Handle("/status", withBrowserCORS(auth.RequireBearerToken(token, statusHandler)))
	mux.Handle("/turn-credentials", withBrowserCORS(auth.RequireBearerToken(token, turnCredsHandler)))

	return withCORS(mux)
}

// withCORS пускает обычное приложение Уголок к агенту на своём домене.
// Без заголовка браузер прячет ответ за «Failed to fetch».
// Список тот же, что у моста push: сайт, тест и оболочки.
func withCORS(next http.Handler) http.Handler {
	allowed := map[string]bool{
		"https://ugolok.tech":      true,
		"https://test.ugolok.tech": true,
		"https://localhost":        true,
		"capacitor://localhost":    true,
		"tauri://localhost":        true,
		"http://tauri.localhost":   true,
		"https://tauri.localhost":  true,
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if origin != "" && allowed[origin] {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
			w.Header().Set("Access-Control-Allow-Methods", "GET, OPTIONS")
			w.Header().Set("Access-Control-Max-Age", "600")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// Те же адреса, что у push-bridge: официальный сайт, тест и оболочки
// (Android Capacitor — https://localhost, Tauri — tauri:// и tauri.localhost).
var browserCORSOrigins = map[string]bool{
	"https://ugolok.tech":      true,
	"https://test.ugolok.tech": true,
	"https://localhost":        true,
	"tauri://localhost":        true,
	"http://tauri.localhost":   true,
	"https://tauri.localhost":  true,
}

func withBrowserCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if origin != "" && browserCORSOrigins[origin] {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
		}
		if r.Method == http.MethodOptions {
			w.Header().Set("Access-Control-Allow-Methods", "GET, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
			w.Header().Set("Access-Control-Max-Age", "600")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}
