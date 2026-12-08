package federation

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/nbd-wtf/go-nostr"
)

// Querier — чтение пира. В тестах подменяется без сети.
type Querier interface {
	FetchSelf(ctx context.Context, relayURL string) (string, error)
	Query(ctx context.Context, relayURL string, filter nostr.Filter) ([]nostr.Event, error)
}

// Sink — запись в свой relay. inserted=false, если событие уже было (дубль).
type Sink interface {
	Publish(ctx context.Context, event nostr.Event) (inserted bool, err error)
}

// Deleter удаляет чужие события по id. ErrDeleteUnavailable — бинарника нет,
// журнал id не забываем.
type Deleter interface {
	Delete(ctx context.Context, ids []string) error
}

var ErrDeleteUnavailable = errors.New("strfry delete недоступен")

type Net struct {
	Client *http.Client
}

func (n *Net) client() *http.Client {
	if n != nil && n.Client != nil {
		return n.Client
	}
	return http.DefaultClient
}

func (n *Net) FetchSelf(ctx context.Context, relayURL string) (string, error) {
	u := strings.TrimSpace(relayURL)
	switch {
	case strings.HasPrefix(u, "wss://"):
		u = "https://" + strings.TrimPrefix(u, "wss://")
	case strings.HasPrefix(u, "ws://"):
		u = "http://" + strings.TrimPrefix(u, "ws://")
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Accept", "application/nostr+json")
	resp, err := n.client().Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("nip11: %s", resp.Status)
	}
	var doc struct {
		Self string `json:"self"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&doc); err != nil {
		return "", err
	}
	return strings.ToLower(strings.TrimSpace(doc.Self)), nil
}

func (n *Net) Query(ctx context.Context, relayURL string, filter nostr.Filter) ([]nostr.Event, error) {
	ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	r, err := nostr.RelayConnect(ctx, relayURL)
	if err != nil {
		return nil, err
	}
	defer r.Close()
	sub, err := r.Subscribe(ctx, nostr.Filters{filter})
	if err != nil {
		return nil, err
	}
	defer sub.Unsub()
	var out []nostr.Event
	for {
		select {
		case ev, ok := <-sub.Events:
			if !ok {
				return out, nil
			}
			if ev != nil {
				out = append(out, *ev)
			}
		case <-sub.EndOfStoredEvents:
			return out, nil
		case reason := <-sub.ClosedReason:
			return out, fmt.Errorf("relay закрыл подписку: %s", reason)
		case <-ctx.Done():
			return out, ctx.Err()
		}
	}
}

// OwnRelay публикует в свой strfry с заголовком федеративного входа.
type OwnRelay struct {
	URL       string
	IngressIP string
	relay     *nostr.Relay
}

func (o *OwnRelay) Connect(ctx context.Context) error {
	r := nostr.NewRelay(context.Background(), o.URL)
	r.RequestHeader = http.Header{"X-Forwarded-For": []string{o.IngressIP}}
	if err := r.Connect(ctx); err != nil {
		return err
	}
	o.relay = r
	return nil
}

func (o *OwnRelay) Close() {
	if o.relay != nil {
		o.relay.Close()
	}
}

func (o *OwnRelay) Publish(ctx context.Context, event nostr.Event) (bool, error) {
	err := o.relay.Publish(ctx, event)
	if err == nil {
		return true, nil
	}
	if strings.Contains(strings.ToLower(err.Error()), "duplicate") {
		return false, nil
	}
	return false, err
}

// FetchPushGroups ходит на внутренний GET моста. Пустой URL — источника (a) нет.
func FetchPushGroups(ctx context.Context, client *http.Client, url, token string) ([]string, error) {
	if strings.TrimSpace(url) == "" || strings.TrimSpace(token) == "" {
		return nil, nil
	}
	if client == nil {
		client = http.DefaultClient
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("группы push: %s", resp.Status)
	}
	var body struct {
		Groups []string `json:"groups"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&body); err != nil {
		return nil, err
	}
	return CleanGroups(body.Groups), nil
}
