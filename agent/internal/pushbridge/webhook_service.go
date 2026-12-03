// webhook_service.go — канал «вебхук» поверх существующего конвейера push:
// то же событие с /internal/event, что идёт в ntfy, сопоставляется с таблицей
// webhooks и уходит в Dispatcher. Сбой вебхука не влияет ни на ntfy, ни на relay.
package pushbridge

import (
	"context"
	"log"
	"time"
)

type WebhookService struct {
	Store      *WebhookStore
	Dispatcher *Dispatcher
}

func NewWebhookService(store *WebhookStore, opt WebhookOptions) *WebhookService {
	return &WebhookService{Store: store, Dispatcher: NewDispatcher(store, opt)}
}

func usable(wh *Webhook, now time.Time) bool {
	return wh.Status == WebhookActive && !now.After(wh.ExpiresAt)
}

// HandleEvent — матрица как у matcher.go: 445 → message (по h), 1059 → request
// (по p), 20075 → call (по p). Свои события (тег un под self-ключом владельца)
// не будят владельца (решение В2).
func (s *WebhookService) HandleEvent(ctx context.Context, ev RelayEvent) error {
	now := time.Now()
	at := now
	if ev.CreatedAt > 0 {
		at = time.Unix(ev.CreatedAt, 0)
		if at.After(now) || now.Sub(at) > time.Hour {
			at = now // чужим часам в first_at/last_at не верим
		}
	}
	switch ev.Kind {
	case KindMLSMessage:
		h, ok := tagValue(ev.Tags, "h")
		if !ok {
			return nil
		}
		hooks, err := s.Store.ActiveForGroup(ctx, h, now)
		if err != nil {
			return err
		}
		for i := range hooks {
			wh := &hooks[i]
			if wh.Kinds&WebhookKindMessages == 0 || IsOwnEvent(wh.SelfKey, ev, h) {
				continue
			}
			s.Dispatcher.Enqueue(wh.PubkeyHash, wh.WindowSec, DeliveryMessage, ChatLabel(wh.Secret, h), at)
		}
	case KindGiftWrap, KindCallSignal:
		p, ok := tagValue(ev.Tags, "p")
		if !ok {
			return nil
		}
		wh, err := s.Store.Get(ctx, HashPubkey(p))
		if err == ErrNotFound {
			return nil
		}
		if err != nil {
			return err
		}
		if !usable(wh, now) || IsOwnEvent(wh.SelfKey, ev, p) {
			return nil
		}
		if ev.Kind == KindGiftWrap && wh.Kinds&WebhookKindRequests != 0 {
			s.Dispatcher.Enqueue(wh.PubkeyHash, wh.WindowSec, DeliveryRequest, "", at)
		}
		if ev.Kind == KindCallSignal && wh.Kinds&WebhookKindCalls != 0 {
			s.Dispatcher.Enqueue(wh.PubkeyHash, wh.WindowSec, DeliveryCall, "", at)
		}
	}
	return nil
}

// Maintain — раз в час из main: удалить истёкшие и предупредить тех, кому
// осталось меньше 3 дней (type:"expiring", решение В7).
func (s *WebhookService) Maintain(ctx context.Context, now time.Time) {
	if n, err := s.Store.DeleteExpired(ctx, now); err != nil {
		log.Printf("pushbridge: webhook очистка: %v", err)
	} else if n > 0 {
		log.Printf("pushbridge: удалено истёкших вебхуков: %d", n)
	}
	ids, err := s.Store.ExpiringSoon(ctx, now, 3*24*time.Hour)
	if err != nil {
		log.Printf("pushbridge: webhook expiring: %v", err)
		return
	}
	for _, ph := range ids {
		wh, err := s.Store.Get(ctx, ph)
		if err != nil {
			continue
		}
		s.Dispatcher.SendExpiring(ctx, wh)
		// Отмечаем независимо от исхода — предупреждение одно, не спамим.
		_, _ = s.Store.db.ExecContext(ctx, `UPDATE webhooks SET expiring_sent_at = ? WHERE pubkey_hash = ?`, now.Unix(), ph)
	}
}
