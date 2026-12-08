package federation

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/nbd-wtf/go-nostr"
	"ugolok.tech/agent/internal/pushbridge"
)

const (
	// Первые числа антиспама: на пира и на получателя, без proof of work.
	// Сутки и минута считаются отдельно. 429 — повод повторить, не потеря.
	defaultPeerPerMinute      = 120
	defaultPeerPerDay         = 5000
	defaultRecipientPerMinute = 30
	defaultRecipientPerDay    = 500

	// StoplightThreshold и StoplightCooldown — как у Mastodon DeliveryWorker.
	StoplightThreshold = 10
	StoplightCooldown  = 60 * time.Second

	maxGiftBatch = 200
	maxEventSize = 262144
)

// RetryDelay — пауза Sidekiq, которой пользуется Mastodon:
// (retry_count ** 4) + 15 секунд, без джиттера. После 16 попыток — раз в сутки.
// failures — сколько отказов уже было, начиная с 1.
func RetryDelay(failures int) time.Duration {
	n := failures - 1
	if n < 0 {
		n = 0
	}
	if n >= 16 {
		return 24 * time.Hour
	}
	x := int64(n)
	return time.Duration(x*x*x*x+15) * time.Second
}

func expired(enqueued int64, now time.Time) bool {
	return now.Unix()-enqueued > int64(DefaultHistory/time.Second)
}

// Poster отправляет подписанное тело на inbox пира.
type Poster interface {
	Post(ctx context.Context, url string, body []byte, auth string) (status int, err error)
}

// HTTPPoster ходит наружу клиентом без прокси и без внутренних адресов.
type HTTPPoster struct {
	Client *http.Client
}

func (h HTTPPoster) Post(ctx context.Context, url string, body []byte, auth string) (int, error) {
	client := h.Client
	if client == nil {
		client = pushbridge.NewSafeHTTPClient(false)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", auth)
	resp, err := client.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	return resp.StatusCode, nil
}

// IngestSpool забирает принятые местные 1059 и ставит их в очередь пира
// или в ожидание, пока не известен остров получателя.
func IngestSpool(ctx context.Context, st *Store, path string, peers []Peer, publicRelay string, now time.Time) error {
	if st == nil || strings.TrimSpace(path) == "" {
		return nil
	}
	off, err := st.GiftOffset(ctx)
	if err != nil {
		return err
	}
	lines, next, err := ReadGiftSpool(path, off, maxGiftBatch)
	if err != nil {
		return err
	}
	for _, line := range lines {
		if err := ingestLine(ctx, st, line, peers, publicRelay, now); err != nil {
			return err
		}
	}
	if err := promotePending(ctx, st, peers, publicRelay, now); err != nil {
		return err
	}
	if next != off {
		if err := st.SetGiftOffset(ctx, next); err != nil {
			return err
		}
	}
	before := now.Add(-DefaultHistory).Unix()
	return st.PruneMail(ctx, before, now.Unix()/60-2, now.Unix()/86400-2)
}

func ingestLine(ctx context.Context, st *Store, line string, peers []Peer, publicRelay string, now time.Time) error {
	ev, ok := parseGift(line)
	if !ok {
		return nil
	}
	ps := pTags(ev)
	if len(ps) != 1 {
		return nil
	}
	peerID, local, known, err := st.LookupHome(ctx, ps[0], peers, publicRelay)
	if err != nil {
		return err
	}
	if known && local {
		return nil
	}
	if known && peerID != "" {
		return st.Enqueue(ctx, ev.ID, peerID, line, now.Unix())
	}
	return st.Hold(ctx, ev.ID, line, now.Unix())
}

func promotePending(ctx context.Context, st *Store, peers []Peer, publicRelay string, now time.Time) error {
	pending, err := st.Pending(ctx, maxGiftBatch)
	if err != nil {
		return err
	}
	for _, item := range pending {
		if expired(item.Enqueued, now) {
			if err := st.DropQueued(ctx, item.ID); err != nil {
				return err
			}
			continue
		}
		ev, ok := parseGift(item.Raw)
		if !ok {
			if err := st.DropQueued(ctx, item.ID); err != nil {
				return err
			}
			continue
		}
		ps := pTags(ev)
		if len(ps) != 1 {
			if err := st.DropQueued(ctx, item.ID); err != nil {
				return err
			}
			continue
		}
		peerID, local, known, err := st.LookupHome(ctx, ps[0], peers, publicRelay)
		if err != nil {
			return err
		}
		if !known {
			continue
		}
		if local {
			if err := st.DropQueued(ctx, item.ID); err != nil {
				return err
			}
			continue
		}
		if err := st.Enqueue(ctx, ev.ID, peerID, item.Raw, item.Enqueued); err != nil {
			return err
		}
	}
	return nil
}

func parseGift(line string) (nostr.Event, bool) {
	var ev nostr.Event
	if json.Unmarshal([]byte(line), &ev) != nil {
		return nostr.Event{}, false
	}
	if ev.Kind != 1059 || ev.ID == "" || len(line) > maxEventSize {
		return nostr.Event{}, false
	}
	ok, err := ev.CheckSignature()
	if err != nil || !ok {
		return nostr.Event{}, false
	}
	return ev, true
}

func pTags(ev nostr.Event) []string {
	var out []string
	for _, tag := range ev.Tags {
		if len(tag) >= 2 && tag[0] == "p" && tag[1] != "" {
			out = append(out, strings.ToLower(tag[1]))
		}
	}
	return out
}

// DeliverDue отправляет созревшие конверты. Успех удаляет строку.
// Сеть и 5xx крутят светофор. 429 ждёт минуту и светофор не трогает.
func DeliverDue(ctx context.Context, st *Store, key Key, peers []Peer, now time.Time, post Poster, lim Limits, limit int) error {
	if st == nil || post == nil || key.Secret == "" {
		return nil
	}
	if limit <= 0 {
		limit = 20
	}
	due, err := st.Due(ctx, now.Unix(), limit)
	if err != nil {
		return err
	}
	byID := map[string]Peer{}
	for _, p := range peers {
		byID[p.ID] = p
	}
	for _, item := range due {
		if err := ctx.Err(); err != nil {
			return err
		}
		if expired(item.Enqueued, now) {
			log.Printf("federation-server: конверт %s пиру %s снят по сроку 30 дней", item.ID, item.Peer)
			if err := st.DropQueued(ctx, item.ID); err != nil {
				return err
			}
			continue
		}
		paused, until, err := st.PeerPaused(ctx, item.Peer, now)
		if err != nil {
			return err
		}
		if paused {
			if err := st.Schedule(ctx, item.ID, item.Attempts, until.Unix()); err != nil {
				return err
			}
			continue
		}
		peer, ok := byID[item.Peer]
		if !ok {
			continue
		}
		inbox, err := InboxPublicURL(peer.Relay)
		if err != nil {
			log.Printf("federation-server: пир %s: inbox не собран: %v", peer.ID, err)
			continue
		}
		if _, err := ValidatePeerURL(peer.Relay, []string{peer.Relay}); err != nil {
			log.Printf("federation-server: пир %s: relay не проходит проверку: %v", peer.ID, err)
			continue
		}
		ev, ok := parseGift(item.Raw)
		if !ok {
			if err := st.DropQueued(ctx, item.ID); err != nil {
				return err
			}
			continue
		}
		ps := pTags(ev)
		if len(ps) != 1 {
			if err := st.DropQueued(ctx, item.ID); err != nil {
				return err
			}
			continue
		}
		allowed, err := st.TakeLimits(ctx, lim, peer.ID, ps[0], now)
		if err != nil {
			return err
		}
		if !allowed {
			if err := st.Schedule(ctx, item.ID, item.Attempts, now.Add(time.Minute).Unix()); err != nil {
				return err
			}
			continue
		}
		body, err := json.Marshal([]nostr.Event{ev})
		if err != nil {
			return err
		}
		auth, err := pushbridge.SignNIP98(key.Secret, http.MethodPost, inbox, body)
		if err != nil {
			return err
		}
		status, postErr := post.Post(ctx, inbox, body, auth)
		if err := applyDelivery(ctx, st, item, peer.ID, status, postErr, now); err != nil {
			return err
		}
	}
	return nil
}

func applyDelivery(ctx context.Context, st *Store, item queued, peerID string, status int, postErr error, now time.Time) error {
	if postErr == nil && status >= 200 && status < 300 {
		if err := st.NoteSuccess(ctx, peerID); err != nil {
			return err
		}
		return st.DropQueued(ctx, item.ID)
	}
	attempts := item.Attempts + 1
	next := now.Add(RetryDelay(attempts))
	if postErr != nil || status >= 500 || status == 0 {
		if err := st.NoteFailure(ctx, peerID, now); err != nil {
			return err
		}
		log.Printf("federation-server: доставка %s пиру %s: %s", item.ID, peerID, deliveryErr(status, postErr))
	} else if status == 429 {
		next = now.Add(time.Minute)
		log.Printf("federation-server: пир %s ограничил приём, повтор через минуту", peerID)
	} else if status == 400 {
		log.Printf("federation-server: пир %s отверг конверт %s как неверный, снимаю", peerID, item.ID)
		return st.DropQueued(ctx, item.ID)
	} else {
		log.Printf("federation-server: доставка %s пиру %s: HTTP %d", item.ID, peerID, status)
	}
	return st.Schedule(ctx, item.ID, attempts, next.Unix())
}

func deliveryErr(status int, err error) string {
	if err != nil {
		return err.Error()
	}
	if status == 0 {
		return "нет ответа"
	}
	return http.StatusText(status)
}
