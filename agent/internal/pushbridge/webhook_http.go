// webhook_http.go — /push/webhook (ТЗ §5.1). Авторизация NIP-98 как у
// /push/register, но тег payload (sha256 тела) ОБЯЗАТЕЛЕН для POST/PUT.
//
//	GET    /push/webhook       — статус (без секрета)
//	POST   /push/webhook       — создать или заменить; секрет показывается один раз
//	PUT    /push/webhook       — изменить url/kinds/groups/window, сменить секрет,
//	                             включить снова; любой PUT продлевает срок (90 дней)
//	DELETE /push/webhook       — удалить
//	POST   /push/webhook/test  — тестовая доставка type:"ping"
//
// Канал выключается целиком переменной PUSH_WEBHOOK_ENABLED (main.go): без неё
// маршруты не регистрируются (404), доставок нет.
package pushbridge

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"
)

const maxWebhookBody = 64 * 1024

// Лимит изменений регистрации на pubkey (§5.1): 10 в час; чтение статуса — 120 в час.
const (
	webhookMutationsPerHour = 10
	webhookReadsPerHour     = 120
)

type WebhookAPIConfig struct {
	BaseURL        string // внешний URL /push/webhook — сверяется с тегом u NIP-98
	Policy         URLPolicy
	Writers        func(pubkeyHex string) bool // nil — разрешено всем
	AllowedOrigins map[string]bool

	// validateURL — подмена проверки адреса в тестах (httptest слушает
	// http://127.0.0.1, который боевая политика законно отвергает).
	validateURL func(string, URLPolicy) (string, error)
}

type WebhookAPI struct {
	svc *WebhookService
	cfg WebhookAPIConfig

	mu     sync.Mutex
	limits map[string]*hourCounter
}

func NewWebhookAPI(svc *WebhookService, cfg WebhookAPIConfig) *WebhookAPI {
	cfg.BaseURL = strings.TrimRight(cfg.BaseURL, "/")
	return &WebhookAPI{svc: svc, cfg: cfg, limits: map[string]*hourCounter{}}
}

func (a *WebhookAPI) allow(key string, limit int) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := time.Now()
	c := a.limits[key]
	if c == nil || now.Sub(c.start) >= time.Hour {
		c = &hourCounter{start: now}
		a.limits[key] = c
	}
	if c.n >= limit {
		return false
	}
	c.n++
	return true
}

func (a *WebhookAPI) Register(mux *http.ServeMux) {
	mux.HandleFunc("/push/webhook", a.handle)
	mux.HandleFunc("/push/webhook/test", a.handleTest)
}

func (a *WebhookAPI) cors(w http.ResponseWriter, r *http.Request) bool {
	if origin := r.Header.Get("Origin"); origin != "" && a.cfg.AllowedOrigins[origin] {
		w.Header().Set("Access-Control-Allow-Origin", origin)
		w.Header().Set("Vary", "Origin")
	}
	if r.Method == http.MethodOptions {
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization")
		w.WriteHeader(http.StatusNoContent)
		return true
	}
	return false
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func jsonError(w http.ResponseWriter, code int, reason string) {
	writeJSON(w, code, map[string]string{"error": reason})
}

// auth — NIP-98 + payload + whitelist + лимит. Возвращает pubkeyHash и тело.
func (a *WebhookAPI) auth(w http.ResponseWriter, r *http.Request, url string) (string, []byte, bool) {
	body, err := io.ReadAll(io.LimitReader(r.Body, maxWebhookBody+1))
	if err != nil || len(body) > maxWebhookBody {
		jsonError(w, http.StatusRequestEntityTooLarge, "body-too-large")
		return "", nil, false
	}
	pubkey, err := VerifyNIP98Body(r, url, body, true)
	if err != nil {
		log.Printf("pushbridge: webhook nip98: %s", NIP98Reason(err))
		jsonError(w, http.StatusUnauthorized, "unauthorized")
		return "", nil, false
	}
	if a.cfg.Writers != nil && !a.cfg.Writers(pubkey) {
		jsonError(w, http.StatusForbidden, "not-a-writer")
		return "", nil, false
	}
	ph := HashPubkey(pubkey)
	limit, bucket := webhookMutationsPerHour, "m:"+ph
	if r.Method == http.MethodGet {
		limit, bucket = webhookReadsPerHour, "r:"+ph
	}
	if !a.allow(bucket, limit) {
		w.Header().Set("Retry-After", "3600")
		jsonError(w, http.StatusTooManyRequests, "rate-limited")
		return "", nil, false
	}
	return ph, body, true
}

type webhookRequest struct {
	URL       *string   `json:"url"`
	Kinds     *[]string `json:"kinds"`
	Groups    *[]string `json:"groups"`
	WindowSec *int      `json:"window_sec"`
	SelfKey   *string   `json:"self_key"` // hex 32 байта; "" — выключить «не будить на свои»
	// §5.4: заголовок авторизации. auth_header_name "" — убрать заголовок;
	// имя без значения — переименовать, сохранив прежнее значение.
	AuthHeaderName  *string `json:"auth_header_name"`
	AuthHeaderValue *string `json:"auth_header_value"`
	// §3.1 Н1: chat_names_enabled false — выключить и удалить имена;
	// chat_names — полная замена карты {h: имя} (только при включённом флажке).
	ChatNamesEnabled *bool             `json:"chat_names_enabled"`
	ChatNames        map[string]string `json:"chat_names"`
	RotateSecret     bool              `json:"rotate_secret"`
	Reenable         bool              `json:"reenable"`
}

type webhookStatus struct {
	Status         string   `json:"status"`
	URL            string   `json:"url"`
	Kinds          []string `json:"kinds"`
	WindowSec      int      `json:"window_sec"`
	OwnSuppressed  bool     `json:"own_suppressed"`
	GroupsCount    int      `json:"groups_count"`
	LastOKAt       int64    `json:"last_ok_at,omitempty"`
	LastError      string   `json:"last_error,omitempty"`
	DisabledReason string   `json:"disabled_reason,omitempty"`
	ExpiresAt      int64    `json:"expires_at"`
	// §5.4: только имя и признак; значение наружу не отдаётся никогда.
	AuthHeaderName string `json:"auth_header_name,omitempty"`
	AuthHeaderSet  bool   `json:"auth_header_set"`
	// §3.1 Н1: только флажок и число; сами имена наружу не отдаются.
	ChatNamesEnabled bool   `json:"chat_names_enabled"`
	ChatNamesCount   int    `json:"chat_names_count"`
	Secret           string `json:"secret,omitempty"` // только в ответе на создание и смену секрета
}

func statusOf(wh *Webhook) webhookStatus {
	return webhookStatus{
		Status:           wh.Status,
		URL:              wh.URL,
		Kinds:            kindNames(wh.Kinds),
		WindowSec:        wh.WindowSec,
		OwnSuppressed:    len(wh.SelfKey) > 0,
		GroupsCount:      len(wh.Groups),
		LastOKAt:         unixOrZero(wh.LastOKAt),
		LastError:        wh.LastError,
		DisabledReason:   wh.DisabledReason,
		ExpiresAt:        wh.ExpiresAt.Unix(),
		AuthHeaderName:   wh.AuthHeaderName,
		AuthHeaderSet:    wh.AuthHeaderName != "" && wh.AuthHeaderValue != "",
		ChatNamesEnabled: wh.ChatNamesOn,
		ChatNamesCount:   len(wh.ChatNames),
	}
}

func validGroupHex(g string) bool {
	if len(g) == 0 || len(g) > 128 {
		return false
	}
	_, err := hex.DecodeString(g)
	return err == nil
}

// apply переносит поля запроса в wh. Возвращает причину отказа или "".
func (a *WebhookAPI) apply(wh *Webhook, req webhookRequest) (urlChanged bool, reason string) {
	if req.URL != nil {
		validate := ValidateWebhookURL
		if a.cfg.validateURL != nil {
			validate = a.cfg.validateURL
		}
		norm, err := validate(strings.TrimSpace(*req.URL), a.cfg.Policy)
		if err != nil {
			return false, err.Error()
		}
		urlChanged = norm != wh.URL
		wh.URL = norm
	}
	if req.Kinds != nil {
		mask, err := parseKinds(*req.Kinds)
		if err != nil {
			return false, "bad-kinds"
		}
		wh.Kinds = mask
	}
	if req.Groups != nil {
		if len(*req.Groups) > MaxGroupsPerRegistration {
			return false, "too-many-groups"
		}
		for _, g := range *req.Groups {
			if !validGroupHex(g) {
				return false, "bad-group"
			}
		}
		wh.Groups = append([]string{}, *req.Groups...)
	}
	if req.WindowSec != nil {
		if *req.WindowSec < 10 || *req.WindowSec > 300 {
			return false, "bad-window"
		}
		wh.WindowSec = *req.WindowSec
	}
	if req.SelfKey != nil {
		if *req.SelfKey == "" {
			wh.SelfKey = nil
		} else {
			k, err := hex.DecodeString(*req.SelfKey)
			if err != nil || len(k) != 32 {
				return false, "bad-self-key"
			}
			wh.SelfKey = k
		}
	}
	headerChanged, reason := applyAuthHeader(wh, req)
	if reason != "" {
		return false, reason
	}
	if reason := applyChatNames(wh, req); reason != "" {
		return false, reason
	}
	// смена заголовка — как смена адреса: приёмник может начать отвечать иначе,
	// поэтому повторная проверка ping (§5.2).
	return urlChanged || headerChanged, ""
}

// applyAuthHeader — §5.4. Возвращает, изменился ли заголовок, или причину отказа.
func applyAuthHeader(wh *Webhook, req webhookRequest) (bool, string) {
	if req.AuthHeaderName == nil && req.AuthHeaderValue == nil {
		return false, ""
	}
	oldName, oldValue := wh.AuthHeaderName, wh.AuthHeaderValue
	name := oldName
	if req.AuthHeaderName != nil {
		name = strings.TrimSpace(*req.AuthHeaderName)
	}
	if name == "" {
		if req.AuthHeaderValue != nil && *req.AuthHeaderValue != "" {
			return false, "bad-header-name"
		}
		wh.AuthHeaderName, wh.AuthHeaderValue = "", ""
		return oldName != "", ""
	}
	if r := ValidateAuthHeaderName(name); r != "" {
		return false, r
	}
	value := oldValue
	if req.AuthHeaderValue != nil {
		value = *req.AuthHeaderValue
	}
	if value == "" {
		return false, "header-value-required"
	}
	if r := ValidateAuthHeaderValue(value); r != "" {
		return false, r
	}
	wh.AuthHeaderName, wh.AuthHeaderValue = name, value
	return name != oldName || value != oldValue, ""
}

// applyChatNames — §3.1 Н1. Имена не влияют на проверку адреса (без ping).
// Вызывается после применения groups: карта подрезается под текущий список.
func applyChatNames(wh *Webhook, req webhookRequest) string {
	if req.ChatNamesEnabled != nil {
		wh.ChatNamesOn = *req.ChatNamesEnabled
		if !wh.ChatNamesOn {
			wh.ChatNames = nil // выключение удаляет сохранённые имена
		}
	}
	if req.ChatNames != nil {
		if !wh.ChatNamesOn {
			return "chat-names-disabled"
		}
		if r := ValidateChatNames(req.ChatNames); r != "" {
			return r
		}
		wh.ChatNames = req.ChatNames
	}
	wh.ChatNames = pruneChatNames(wh.ChatNames, wh.Groups)
	return ""
}

// verify — ping и перевод в active при 2xx (§5.2). Сохраняет результат.
func (a *WebhookAPI) verify(ctx context.Context, wh *Webhook) DeliveryResult {
	res := a.svc.Dispatcher.Ping(ctx, wh)
	if res.OK {
		wh.Status, wh.LastOKAt, wh.LastError, wh.FailStreak, wh.FirstFailAt, wh.DisabledReason = WebhookActive, time.Now(), "", 0, time.Time{}, ""
	} else {
		if wh.Status != WebhookDisabled {
			wh.Status = WebhookPendingVerify
		}
		wh.LastError = res.Code
	}
	return res
}

func (a *WebhookAPI) handle(w http.ResponseWriter, r *http.Request) {
	if a.cors(w, r) {
		return
	}
	switch r.Method {
	case http.MethodGet, http.MethodPost, http.MethodPut, http.MethodDelete:
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	ph, body, ok := a.auth(w, r, a.cfg.BaseURL)
	if !ok {
		return
	}
	ctx := r.Context()
	store := a.svc.Store
	now := time.Now()

	switch r.Method {
	case http.MethodGet:
		wh, err := store.Get(ctx, ph)
		if err == ErrNotFound {
			jsonError(w, http.StatusNotFound, "not-found")
			return
		}
		if err != nil {
			log.Printf("pushbridge: webhook get: %v", err)
			jsonError(w, http.StatusInternalServerError, "internal")
			return
		}
		writeJSON(w, http.StatusOK, statusOf(wh))

	case http.MethodDelete:
		a.svc.Dispatcher.Forget(ph)
		if err := store.Delete(ctx, ph); err != nil && err != ErrNotFound {
			log.Printf("pushbridge: webhook delete: %v", err)
			jsonError(w, http.StatusInternalServerError, "internal")
			return
		}
		w.WriteHeader(http.StatusNoContent)

	case http.MethodPost:
		var req webhookRequest
		if err := json.Unmarshal(body, &req); err != nil {
			jsonError(w, http.StatusBadRequest, "invalid-body")
			return
		}
		if req.URL == nil {
			jsonError(w, http.StatusBadRequest, "url-required")
			return
		}
		secret, err := GenerateWebhookSecret()
		if err != nil {
			jsonError(w, http.StatusInternalServerError, "internal")
			return
		}
		wh := &Webhook{PubkeyHash: ph, Secret: secret, Kinds: WebhookKindAll, WindowSec: 30,
			Status: WebhookPendingVerify, CreatedAt: now, ExpiresAt: now.Add(WebhookTTL)}
		if _, reason := a.apply(wh, req); reason != "" {
			jsonError(w, http.StatusBadRequest, reason)
			return
		}
		a.svc.Dispatcher.Forget(ph)
		a.verify(ctx, wh)
		if err := store.Upsert(ctx, *wh); err != nil {
			log.Printf("pushbridge: webhook upsert: %v", err)
			jsonError(w, http.StatusInternalServerError, "internal")
			return
		}
		st := statusOf(wh)
		st.Secret = secret
		writeJSON(w, http.StatusCreated, st)

	case http.MethodPut:
		var req webhookRequest
		if len(body) > 0 {
			if err := json.Unmarshal(body, &req); err != nil {
				jsonError(w, http.StatusBadRequest, "invalid-body")
				return
			}
		}
		wh, err := store.Get(ctx, ph)
		if err == ErrNotFound {
			jsonError(w, http.StatusNotFound, "not-found")
			return
		}
		if err != nil {
			log.Printf("pushbridge: webhook get: %v", err)
			jsonError(w, http.StatusInternalServerError, "internal")
			return
		}
		urlChanged, reason := a.apply(wh, req)
		if reason != "" {
			jsonError(w, http.StatusBadRequest, reason)
			return
		}
		newSecret := ""
		if req.RotateSecret {
			if newSecret, err = GenerateWebhookSecret(); err != nil {
				jsonError(w, http.StatusInternalServerError, "internal")
				return
			}
			wh.Secret = newSecret
		}
		wh.ExpiresAt, wh.ExpiringSentAt = now.Add(WebhookTTL), time.Time{}
		if urlChanged || req.Reenable || wh.Status == WebhookPendingVerify {
			if urlChanged || req.Reenable {
				wh.Status = WebhookPendingVerify
			}
			a.svc.Dispatcher.Forget(ph)
			a.verify(ctx, wh)
		}
		if err := store.Upsert(ctx, *wh); err != nil {
			log.Printf("pushbridge: webhook upsert: %v", err)
			jsonError(w, http.StatusInternalServerError, "internal")
			return
		}
		st := statusOf(wh)
		st.Secret = newSecret
		writeJSON(w, http.StatusOK, st)
	}
}

func (a *WebhookAPI) handleTest(w http.ResponseWriter, r *http.Request) {
	if a.cors(w, r) {
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	ph, _, ok := a.auth(w, r, a.cfg.BaseURL+"/test")
	if !ok {
		return
	}
	ctx := r.Context()
	wh, err := a.svc.Store.Get(ctx, ph)
	if err == ErrNotFound {
		jsonError(w, http.StatusNotFound, "not-found")
		return
	}
	if err != nil {
		jsonError(w, http.StatusInternalServerError, "internal")
		return
	}
	res := a.verify(ctx, wh)
	if err := a.svc.Store.Upsert(ctx, *wh); err != nil {
		jsonError(w, http.StatusInternalServerError, "internal")
		return
	}
	st := statusOf(wh)
	writeJSON(w, http.StatusOK, map[string]any{"ok": res.OK, "code": res.Code, "status": st})
}
