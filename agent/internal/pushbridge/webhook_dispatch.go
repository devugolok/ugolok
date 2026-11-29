// webhook_dispatch.go — доставка вебхуков (ТЗ §5.3, §6.3, §7).
//
// Модель: «полоса» (lane) на пару (владелец, тип события). Первое событие в
// тихой полосе уходит сразу; события внутри окна склейки (по умолчанию 30 с,
// владелец выбирает 10–300 с) копятся в count/chats и уходят ОДНОЙ хвостовой
// доставкой в конце окна — в отличие от ntfy-склейки, последнее сообщение не
// теряется. Звонок — своя логика «начала сессии» (как coalesce.go), без окна.
//
// Повторы: сеть/5xx/408/429 — через RetryDelays (10 с, 60 с, 5 мин),
// Retry-After учитывается (не дольше MaxRetryAfter). Пока идёт повтор, новые
// события склеиваются в ту же доставку — очередь не растёт. Прочие 4xx —
// без повторов. После DisableAfterFailures неудачных доставок подряд или
// DisableAfterSilence без единой успешной — статус disabled.
//
// Состояние полос — в памяти. Перезапуск теряет только недоставленные сигналы:
// сами сообщения лежат на relay.
package pushbridge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"sort"
	"strconv"
	"sync"
	"time"

	"github.com/google/uuid"
)

const (
	DeliveryMessage  = "message"
	DeliveryRequest  = "request"
	DeliveryCall     = "call"
	DeliveryPing     = "ping"
	DeliveryExpiring = "expiring"
)

// MaxChatsPerDelivery — потолок меток бесед в одной доставке.
const MaxChatsPerDelivery = 20

type WebhookOptions struct {
	DefaultWindow        time.Duration
	MinWindow, MaxWindow time.Duration
	RetryDelays          []time.Duration
	MaxRetryAfter        time.Duration
	HourlyCap            int // на владельца, все типы вместе; 0 — без лимита
	GlobalPerMinute      int // на остров; 0 — без лимита
	DisableAfterFailures int
	DisableAfterSilence  time.Duration
	Workers              int
	CallSessionGap       time.Duration
	Instance             string
	HTTPClient           *http.Client
	UserAgent            string
}

func DefaultWebhookOptions() WebhookOptions {
	return WebhookOptions{
		DefaultWindow:        30 * time.Second,
		MinWindow:            10 * time.Second,
		MaxWindow:            300 * time.Second,
		RetryDelays:          []time.Duration{10 * time.Second, 60 * time.Second, 5 * time.Minute},
		MaxRetryAfter:        10 * time.Minute,
		HourlyCap:            60,
		GlobalPerMinute:      120,
		DisableAfterFailures: 20,
		DisableAfterSilence:  24 * time.Hour,
		Workers:              4,
		CallSessionGap:       CallSessionGap,
		UserAgent:            "Ugolok-Notify/1",
	}
}

type batch struct {
	typ         string
	count       int
	chats       []string
	first, last time.Time
}

func (b *batch) add(chat string, at time.Time) {
	b.count++
	if b.first.IsZero() || at.Before(b.first) {
		b.first = at
	}
	if at.After(b.last) {
		b.last = at
	}
	b.addChat(chat)
}

func (b *batch) addChat(chat string) {
	if chat == "" || len(b.chats) >= MaxChatsPerDelivery {
		return
	}
	for _, c := range b.chats {
		if c == chat {
			return
		}
	}
	b.chats = append(b.chats, chat)
}

func (b *batch) merge(o *batch) {
	if o == nil {
		return
	}
	b.count += o.count
	if !o.first.IsZero() && (b.first.IsZero() || o.first.Before(b.first)) {
		b.first = o.first
	}
	if o.last.After(b.last) {
		b.last = o.last
	}
	for _, c := range o.chats {
		b.addChat(c)
	}
}

type lane struct {
	pending     *batch
	lastSentAt  time.Time
	timer       *time.Timer
	inflight    bool
	attempt     int
	lastCallAt  time.Time
	retryReason string
}

type laneKey struct {
	ph  string
	typ string
}

type hourCounter struct {
	start time.Time
	n     int
}

// DeliveryResult — итог одной попытки.
type DeliveryResult struct {
	OK         bool
	Retryable  bool
	RetryAfter time.Duration
	Code       string // "ok", "http-500", "timeout", "network", "forbidden-address", "redirect"
}

type Dispatcher struct {
	store *WebhookStore
	opt   WebhookOptions

	mu          sync.Mutex
	lanes       map[laneKey]*lane
	hourly      map[string]*hourCounter
	globalStart time.Time
	globalN     int

	sem chan struct{}
	wg  sync.WaitGroup
}

func NewDispatcher(store *WebhookStore, opt WebhookOptions) *Dispatcher {
	if opt.Workers <= 0 {
		opt.Workers = 4
	}
	if opt.HTTPClient == nil {
		opt.HTTPClient = NewSafeHTTPClient(false)
	}
	return &Dispatcher{
		store:  store,
		opt:    opt,
		lanes:  map[laneKey]*lane{},
		hourly: map[string]*hourCounter{},
		sem:    make(chan struct{}, opt.Workers),
	}
}

func (d *Dispatcher) windowFor(sec int) time.Duration {
	w := time.Duration(sec) * time.Second
	if sec <= 0 {
		w = d.opt.DefaultWindow
	}
	if d.opt.MinWindow > 0 && w < d.opt.MinWindow {
		w = d.opt.MinWindow
	}
	if d.opt.MaxWindow > 0 && w > d.opt.MaxWindow {
		w = d.opt.MaxWindow
	}
	return w
}

// Enqueue — одно событие для одного владельца.
func (d *Dispatcher) Enqueue(ph string, windowSec int, typ, chat string, at time.Time) {
	d.mu.Lock()
	defer d.mu.Unlock()
	key := laneKey{ph, typ}
	l := d.lanes[key]
	if l == nil {
		l = &lane{}
		d.lanes[key] = l
	}
	if typ == DeliveryCall {
		newSession := l.lastCallAt.IsZero() || at.Sub(l.lastCallAt) >= d.opt.CallSessionGap
		l.lastCallAt = at
		if !newSession {
			return
		}
		if l.pending == nil {
			l.pending = &batch{typ: typ}
		}
		l.pending.add("", at)
		if !l.inflight && l.timer == nil {
			d.flushLocked(key, l)
		}
		return
	}
	if l.pending == nil {
		l.pending = &batch{typ: typ}
	}
	l.pending.add(chat, at)
	if l.inflight || l.timer != nil {
		return
	}
	window := d.windowFor(windowSec)
	since := time.Since(l.lastSentAt)
	if l.lastSentAt.IsZero() || since >= window {
		d.flushLocked(key, l)
		return
	}
	d.scheduleLocked(key, l, window-since)
}

func (d *Dispatcher) scheduleLocked(key laneKey, l *lane, delay time.Duration) {
	if l.timer != nil {
		l.timer.Stop()
	}
	l.timer = time.AfterFunc(delay, func() { d.onTimer(key) })
}

func (d *Dispatcher) onTimer(key laneKey) {
	d.mu.Lock()
	defer d.mu.Unlock()
	l := d.lanes[key]
	if l == nil {
		return
	}
	l.timer = nil
	if !l.inflight {
		d.flushLocked(key, l)
	}
}

func (d *Dispatcher) allowHourlyLocked(ph string, now time.Time) bool {
	if d.opt.HourlyCap <= 0 {
		return true
	}
	c := d.hourly[ph]
	if c == nil || now.Sub(c.start) >= time.Hour {
		c = &hourCounter{start: now}
		d.hourly[ph] = c
	}
	if c.n >= d.opt.HourlyCap {
		return false
	}
	c.n++
	return true
}

func (d *Dispatcher) allowGlobalLocked(now time.Time) bool {
	if d.opt.GlobalPerMinute <= 0 {
		return true
	}
	if d.globalStart.IsZero() || now.Sub(d.globalStart) >= time.Minute {
		d.globalStart, d.globalN = now, 0
	}
	if d.globalN >= d.opt.GlobalPerMinute {
		return false
	}
	d.globalN++
	return true
}

func (d *Dispatcher) flushLocked(key laneKey, l *lane) {
	if l.pending == nil || l.pending.count == 0 {
		l.pending = nil
		return
	}
	now := time.Now()
	if !d.allowGlobalLocked(now) {
		// Остров упёрся в общий потолок — подождём, событие не теряем.
		d.scheduleLocked(key, l, 10*time.Second)
		return
	}
	if l.attempt == 0 && !d.allowHourlyLocked(key.ph, now) {
		log.Printf("pushbridge: webhook: часовой потолок, доставка %s отброшена", key.typ)
		l.pending = nil
		return
	}
	b := l.pending
	l.pending = nil
	l.inflight = true
	d.wg.Add(1)
	go d.sendBatch(key, b)
}

func (d *Dispatcher) sendBatch(key laneKey, b *batch) {
	defer d.wg.Done()
	d.sem <- struct{}{}
	defer func() { <-d.sem }()

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	wh, err := d.store.Get(ctx, key.ph)
	if err != nil || wh.Status != WebhookActive || time.Now().After(wh.ExpiresAt) {
		d.finish(key, b, DeliveryResult{Code: "gone"}, nil)
		return
	}
	res := d.deliver(ctx, wh, b, nil)
	d.finish(key, b, res, wh)
}

func (d *Dispatcher) finish(key laneKey, b *batch, res DeliveryResult, wh *Webhook) {
	d.mu.Lock()
	l := d.lanes[key]
	if l == nil {
		d.mu.Unlock()
		return
	}
	l.inflight = false
	if wh == nil { // вебхук удалён/выключен — состояние полосы больше не нужно
		if l.timer != nil {
			l.timer.Stop()
		}
		delete(d.lanes, key)
		d.mu.Unlock()
		return
	}
	window := d.windowFor(wh.WindowSec)
	if res.OK {
		l.lastSentAt, l.attempt = time.Now(), 0
		if l.pending != nil {
			d.scheduleLocked(key, l, window)
		}
		d.mu.Unlock()
		d.markOK(key.ph)
		return
	}
	if res.Retryable && l.attempt < len(d.opt.RetryDelays) {
		delay := d.opt.RetryDelays[l.attempt]
		if res.RetryAfter > delay {
			delay = res.RetryAfter
		}
		if d.opt.MaxRetryAfter > 0 && delay > d.opt.MaxRetryAfter {
			delay = d.opt.MaxRetryAfter
		}
		l.attempt++
		merged := &batch{typ: b.typ}
		merged.merge(b)
		merged.merge(l.pending)
		l.pending = merged
		d.scheduleLocked(key, l, delay)
		d.mu.Unlock()
		return
	}
	l.attempt = 0
	if l.pending != nil {
		d.scheduleLocked(key, l, window)
	}
	d.mu.Unlock()
	if disabled := d.recordFailure(key.ph, res.Code); disabled {
		d.dropOwner(key.ph)
	}
}

func (d *Dispatcher) dropOwner(ph string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	for k, l := range d.lanes {
		if k.ph == ph {
			if l.timer != nil {
				l.timer.Stop()
			}
			delete(d.lanes, k)
		}
	}
}

// Forget — вызывается при удалении/замене вебхука.
func (d *Dispatcher) Forget(ph string) { d.dropOwner(ph) }

func (d *Dispatcher) markOK(ph string) {
	_, err := d.store.db.Exec(`UPDATE webhooks SET fail_streak = 0, first_fail_at = 0, last_error = '', last_ok_at = ? WHERE pubkey_hash = ?`,
		time.Now().Unix(), ph)
	if err != nil {
		log.Printf("pushbridge: webhook markOK: %v", err)
	}
}

// recordFailure — +1 к серии неудач; true, если вебхук только что выключен.
func (d *Dispatcher) recordFailure(ph, code string) bool {
	now := time.Now()
	tx, err := d.store.db.Begin()
	if err != nil {
		return false
	}
	defer tx.Rollback()
	var streak int
	var firstFail int64
	var status string
	if err := tx.QueryRow(`SELECT fail_streak, first_fail_at, status FROM webhooks WHERE pubkey_hash = ?`, ph).Scan(&streak, &firstFail, &status); err != nil {
		return false
	}
	streak++
	if firstFail == 0 {
		firstFail = now.Unix()
	}
	reason := ""
	if d.opt.DisableAfterFailures > 0 && streak >= d.opt.DisableAfterFailures {
		reason = "failures"
	} else if d.opt.DisableAfterSilence > 0 && now.Sub(time.Unix(firstFail, 0)) >= d.opt.DisableAfterSilence {
		reason = "silence"
	}
	newStatus := status
	if reason != "" && status == WebhookActive {
		newStatus = WebhookDisabled
	}
	if _, err := tx.Exec(`UPDATE webhooks SET fail_streak = ?, first_fail_at = ?, last_error = ?, status = ?, disabled_reason = CASE WHEN ? != '' THEN ? ELSE disabled_reason END WHERE pubkey_hash = ?`,
		streak, firstFail, code, newStatus, reason, reason, ph); err != nil {
		return false
	}
	if err := tx.Commit(); err != nil {
		return false
	}
	if newStatus == WebhookDisabled && status != WebhookDisabled {
		log.Printf("pushbridge: webhook выключен (%s)", reason)
		return true
	}
	return false
}

type webhookBody struct {
	V         int      `json:"v"`
	Type      string   `json:"type"`
	Count     int      `json:"count,omitempty"`
	Chats     []string `json:"chats,omitempty"`
	ChatNames []string `json:"chat_names,omitempty"` // §3.1 Н1: тот же порядок, что chats; "" — имени нет
	FirstAt   int64    `json:"first_at,omitempty"`
	LastAt    int64    `json:"last_at,omitempty"`
	Challenge string   `json:"challenge,omitempty"`
	ExpiresAt int64    `json:"expires_at,omitempty"`
	Instance  string   `json:"instance,omitempty"`
}

// deliver — одна HTTP-попытка. extra — поля для ping/expiring.
func (d *Dispatcher) deliver(ctx context.Context, wh *Webhook, b *batch, extra func(*webhookBody)) DeliveryResult {
	body := webhookBody{V: 1, Type: b.typ, Instance: d.opt.Instance}
	if b.count > 0 {
		body.Count = b.count
		body.FirstAt, body.LastAt = b.first.Unix(), b.last.Unix()
	}
	if len(b.chats) > 0 {
		chats := append([]string(nil), b.chats...)
		sort.Strings(chats) // порядок не должен выдавать, какая беседа была первой — и стабилен для тестов
		body.Chats = chats
		body.ChatNames = chatNamesFor(wh, chats)
	}
	if extra != nil {
		extra(&body)
	}
	raw, _ := json.Marshal(body)
	ts := time.Now().Unix()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, wh.URL, bytes.NewReader(raw))
	if err != nil {
		return DeliveryResult{Code: "bad-url"}
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", d.opt.UserAgent)
	req.Header.Set("X-Ugolok-Delivery", uuid.NewString())
	req.Header.Set("X-Ugolok-Timestamp", strconv.FormatInt(ts, 10))
	req.Header.Set("X-Ugolok-Signature", SignWebhook(wh.Secret, ts, raw))
	if wh.AuthHeaderName != "" && wh.AuthHeaderValue != "" {
		// §5.4: имя проверено при регистрации (не служебное, не X-Ugolok-*),
		// поэтому подпись выше не перезаписывается.
		req.Header.Set(wh.AuthHeaderName, wh.AuthHeaderValue)
	}

	resp, err := d.opt.HTTPClient.Do(req)
	if err != nil {
		code := "network"
		if errors.Is(err, ErrForbiddenAddress) {
			return DeliveryResult{Code: "forbidden-address"}
		}
		var ne interface{ Timeout() bool }
		if errors.As(err, &ne) && ne.Timeout() {
			code = "timeout"
		}
		log.Printf("pushbridge: webhook %s: %s", hostOf(wh.URL), code)
		return DeliveryResult{Retryable: true, Code: code}
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	resp.Body.Close()

	code := "http-" + strconv.Itoa(resp.StatusCode)
	switch {
	case resp.StatusCode >= 200 && resp.StatusCode < 300:
		return DeliveryResult{OK: true, Code: "ok"}
	case resp.StatusCode >= 300 && resp.StatusCode < 400:
		log.Printf("pushbridge: webhook %s: redirect %d", hostOf(wh.URL), resp.StatusCode)
		return DeliveryResult{Code: "redirect"}
	case resp.StatusCode == 408 || resp.StatusCode == 429 || resp.StatusCode >= 500:
		ra := time.Duration(0)
		if v, err := strconv.Atoi(resp.Header.Get("Retry-After")); err == nil && v > 0 {
			ra = time.Duration(v) * time.Second
		}
		log.Printf("pushbridge: webhook %s: %d (повтор)", hostOf(wh.URL), resp.StatusCode)
		return DeliveryResult{Retryable: true, RetryAfter: ra, Code: code}
	default:
		log.Printf("pushbridge: webhook %s: %d", hostOf(wh.URL), resp.StatusCode)
		return DeliveryResult{Code: code}
	}
}

// Ping — синхронная проверка адреса (§5.2): 2xx в течение 10 с.
func (d *Dispatcher) Ping(ctx context.Context, wh *Webhook) DeliveryResult {
	challenge := uuid.NewString()
	return d.deliver(ctx, wh, &batch{typ: DeliveryPing}, func(b *webhookBody) { b.Challenge = challenge })
}

// SendExpiring — предупреждение «регистрация истекает» (В7), без повторов.
func (d *Dispatcher) SendExpiring(ctx context.Context, wh *Webhook) DeliveryResult {
	return d.deliver(ctx, wh, &batch{typ: DeliveryExpiring}, func(b *webhookBody) { b.ExpiresAt = wh.ExpiresAt.Unix() })
}

// Wait — дождаться отправок, уже взятых в работу (для тестов и остановки).
func (d *Dispatcher) Wait() { d.wg.Wait() }
