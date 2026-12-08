package federation

import (
	"context"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/nbd-wtf/go-nostr"
	"ugolok.tech/agent/internal/pushbridge"
)

const maxInboxEvents = 8

// Inbox принимает POST /.well-known/ugolok-federation/v1/inbox.
// Подпись NIP-98 — ключ острова из peers. Каждое событие: kind 1059,
// своя подпись, ровно один p и этот p — местный человек.
type Inbox struct {
	mu          sync.RWMutex
	st          *Store
	peers       []Peer
	publicURL   string
	publicRelay string
	limits      Limits
	publish     func(ctx context.Context, ev nostr.Event) (bool, error)
	now         func() time.Time
}

func (n *Inbox) SetState(peers []Peer, publicRelay, publicURL string) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.peers = append([]Peer(nil), peers...)
	n.publicRelay = publicRelay
	n.publicURL = publicURL
}

func (n *Inbox) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != inboxPath {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, "метод", http.StatusMethodNotAllowed)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20+1))
	if err != nil {
		http.Error(w, "тело", http.StatusBadRequest)
		return
	}
	if len(body) == 0 {
		http.Error(w, "тело", http.StatusBadRequest)
		return
	}
	if len(body) > 1<<20 {
		http.Error(w, "размер", http.StatusRequestEntityTooLarge)
		return
	}
	n.mu.RLock()
	peers := n.peers
	publicURL := n.publicURL
	publicRelay := n.publicRelay
	lim := n.limits
	st := n.st
	publish := n.publish
	nowFn := n.now
	n.mu.RUnlock()
	if st == nil || publicURL == "" || publish == nil {
		http.Error(w, "не готов", http.StatusServiceUnavailable)
		return
	}
	if nowFn == nil {
		nowFn = time.Now
	}
	pubkey, err := pushbridge.VerifyNIP98Body(r, publicURL, body, true)
	if err != nil {
		http.Error(w, "подпись", http.StatusUnauthorized)
		return
	}
	peer, ok := peerByIsland(peers, pubkey)
	if !ok {
		http.Error(w, "не пир", http.StatusForbidden)
		return
	}
	var events []nostr.Event
	if json.Unmarshal(body, &events) != nil || len(events) == 0 || len(events) > maxInboxEvents {
		http.Error(w, "события", http.StatusBadRequest)
		return
	}
	now := nowFn()
	type fresh struct {
		ev nostr.Event
	}
	var todo []fresh
	for _, ev := range events {
		raw, err := json.Marshal(ev)
		if err != nil || len(raw) > maxEventSize {
			http.Error(w, "размер", http.StatusRequestEntityTooLarge)
			return
		}
		if ev.Kind != 1059 {
			http.Error(w, "kind", http.StatusBadRequest)
			return
		}
		signed, err := ev.CheckSignature()
		if err != nil || !signed {
			http.Error(w, "подпись события", http.StatusUnauthorized)
			return
		}
		ps := pTags(ev)
		if len(ps) != 1 || len(ps[0]) != 64 || !ValidPubkey(ps[0]) {
			http.Error(w, "получатель", http.StatusBadRequest)
			return
		}
		_, local, known, err := st.LookupHome(r.Context(), ps[0], peers, publicRelay)
		if err != nil {
			http.Error(w, "база", http.StatusInternalServerError)
			return
		}
		if !known || !local {
			http.Error(w, "не местный", http.StatusForbidden)
			return
		}
		seen, err := st.SeenInbox(r.Context(), ev.ID)
		if err != nil {
			http.Error(w, "база", http.StatusInternalServerError)
			return
		}
		if seen {
			continue
		}
		todo = append(todo, fresh{ev: ev})
	}
	for _, item := range todo {
		ps := pTags(item.ev)
		ok, err := st.TakeLimits(r.Context(), lim, peer.ID, ps[0], now)
		if err != nil {
			http.Error(w, "база", http.StatusInternalServerError)
			return
		}
		if !ok {
			w.Header().Set("Retry-After", "60")
			http.Error(w, "лимит", http.StatusTooManyRequests)
			return
		}
		if _, err := publish(r.Context(), item.ev); err != nil {
			log.Printf("federation-server: inbox публикация %s: %v", item.ev.ID, err)
			http.Error(w, "relay", http.StatusBadGateway)
			return
		}
		if err := st.MarkInbox(r.Context(), item.ev.ID, now.Unix()); err != nil {
			http.Error(w, "база", http.StatusInternalServerError)
			return
		}
	}
	w.WriteHeader(http.StatusOK)
}

func peerByIsland(peers []Peer, pubkey string) (Peer, bool) {
	pubkey = strings.ToLower(strings.TrimSpace(pubkey))
	for _, p := range peers {
		if p.IslandPubkey != "" && p.IslandPubkey == pubkey {
			return p, true
		}
	}
	return Peer{}, false
}
