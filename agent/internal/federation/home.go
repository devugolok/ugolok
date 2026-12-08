package federation

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/nbd-wtf/go-nostr"
)

// ResolveHome решает, чей это человек, по последнему kind 10050.
// Свой публичный relay важнее пира. Если в событии нет ни нашего адреса,
// ни пира, publishedLocally означает: событие принято нашим relay и мы его
// туда не вставляли.
func ResolveHome(relays []string, peers []Peer, publicRelay string, publishedLocally bool) (peerID string, local, known bool) {
	pub := relayHost(publicRelay)
	for _, r := range relays {
		if h := relayHost(r); h != "" && pub != "" && h == pub {
			return "", true, true
		}
	}
	for _, r := range relays {
		h := relayHost(r)
		if h == "" {
			continue
		}
		for _, p := range peers {
			if h == relayHost(p.Relay) {
				return p.ID, false, true
			}
		}
	}
	if publishedLocally {
		return "", true, true
	}
	return "", false, false
}

// RelayList — адреса из тегов relay события kind 10050.
func RelayList(ev nostr.Event) []string {
	var out []string
	seen := map[string]struct{}{}
	for _, tag := range ev.Tags {
		if len(tag) < 2 || tag[0] != "relay" {
			continue
		}
		r := strings.TrimSpace(tag[1])
		if r == "" {
			continue
		}
		if _, ok := seen[r]; ok {
			continue
		}
		seen[r] = struct{}{}
		out = append(out, r)
	}
	return out
}

// IndexLocalHomes читает kind 10050 с своего relay и помечает авторов,
// чьи события мы не вставляли сами. Ошибка сети не стирает уже известное.
func IndexLocalHomes(ctx context.Context, st *Store, q Querier, relayURL string) error {
	if st == nil || q == nil || strings.TrimSpace(relayURL) == "" {
		return nil
	}
	since, _, err := st.Cursor(ctx, "self", "home")
	if err != nil {
		return err
	}
	cursor := since
	for page := 0; page < maxPages; page++ {
		evs, err := q.Query(ctx, relayURL, nostr.Filter{
			Kinds: []int{10050},
			Since: stamp(cursor),
			Limit: pageSize,
		})
		if err != nil {
			return err
		}
		if len(evs) == 0 {
			return st.SetCursor(ctx, "self", "home", cursor)
		}
		var maxTs int64
		for _, ev := range evs {
			ts := int64(ev.CreatedAt)
			if ts > maxTs {
				maxTs = ts
			}
			if ev.ID == "" {
				continue
			}
			inserted, err := st.WasInserted(ctx, ev.ID)
			if err != nil {
				return err
			}
			if inserted {
				continue
			}
			if err := st.NoteHome(ctx, ev.PubKey, RelayList(ev), ts, true); err != nil {
				return err
			}
		}
		next := maxTs
		if next < cursor {
			next = cursor
		}
		if len(evs) >= pageSize && next == cursor {
			next = cursor + 1
		}
		if err := st.SetCursor(ctx, "self", "home", next); err != nil {
			return err
		}
		if len(evs) < pageSize {
			return nil
		}
		cursor = next
	}
	return nil
}

func indexPulledHome(ctx context.Context, st *Store, ev nostr.Event) error {
	if ev.Kind != 10050 {
		return nil
	}
	return st.NoteHome(ctx, ev.PubKey, RelayList(ev), int64(ev.CreatedAt), false)
}

// homeRelays хранит JSON-массив адресов. Пустой массив — «[]».
func encodeRelays(relays []string) string {
	if relays == nil {
		relays = []string{}
	}
	b, err := json.Marshal(relays)
	if err != nil {
		return "[]"
	}
	return string(b)
}

func decodeRelays(raw string) []string {
	var out []string
	if json.Unmarshal([]byte(raw), &out) != nil {
		return nil
	}
	return out
}
