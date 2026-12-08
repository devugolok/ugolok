package federation

import (
	"context"
	"fmt"
	"log"
	"time"

	"github.com/nbd-wtf/go-nostr"
)

const maxPages = 50
const maxGroups = 300

// Cycle — один проход: набор своих групп, тяга, публикация, чистка чужих 445.
func Cycle(ctx context.Context, st *Store, q Querier, sink Sink, del Deleter, peers []Peer, now time.Time, history time.Duration, journalPath, ownPath, pushURL, pushToken string) error {
	if history <= 0 {
		history = DefaultHistory
	}
	groups, err := collectGroups(ctx, st, journalPath, pushURL, pushToken, now)
	if err != nil {
		return err
	}
	if err := WriteOwnGroups(ownPath, groups); err != nil {
		return err
	}
	own := ownSet(groups)
	for _, peer := range peers {
		if err := ctx.Err(); err != nil {
			return err
		}
		if peer.IslandPubkey != "" {
			self, err := q.FetchSelf(ctx, peer.Relay)
			if err != nil {
				log.Printf("federation-server: пир %s: nip11: %v", peer.ID, err)
				continue
			}
			if self != peer.IslandPubkey {
				log.Printf("federation-server: пир %s: self в nip11 не совпал с islandPubkey, тягу пропускаю", peer.ID)
				continue
			}
		}
		since, ok, err := st.Cursor(ctx, peer.ID, publicStream)
		if err != nil {
			return err
		}
		if !ok {
			since = 0
		}
		if err := pull(ctx, st, q, sink, peer, publicStream, since, now, func(s int64) nostr.Filter {
			return PublicFilter(s)
		}, own); err != nil {
			log.Printf("federation-server: пир %s публичное: %v", peer.ID, err)
		}
		for _, h := range groups {
			stream := groupStream(h)
			gsince, ok, err := st.Cursor(ctx, peer.ID, stream)
			if err != nil {
				return err
			}
			if !ok {
				gsince = HistorySince(now, history)
			}
			h := h
			if err := pull(ctx, st, q, sink, peer, stream, gsince, now, func(s int64) nostr.Filter {
				return GroupFilter(h, s)
			}, own); err != nil {
				log.Printf("federation-server: пир %s группа: %v", peer.ID, err)
			}
		}
	}
	return prune(ctx, st, del, now, history)
}

func collectGroups(ctx context.Context, st *Store, journalPath, pushURL, pushToken string, now time.Time) ([]string, error) {
	off, err := st.JournalOffset(ctx)
	if err != nil {
		return nil, err
	}
	fresh, next, err := ReadJournal(journalPath, off)
	if err != nil {
		return nil, err
	}
	if err := st.AddLocalGroups(ctx, fresh, now.Unix()); err != nil {
		return nil, err
	}
	if err := st.SetJournalOffset(ctx, next); err != nil {
		return nil, err
	}
	local, err := st.LocalGroups(ctx)
	if err != nil {
		return nil, err
	}
	pushed, err := FetchPushGroups(ctx, nil, pushURL, pushToken)
	if err != nil {
		log.Printf("federation-server: группы push недоступны, беру прошлый снимок: %v", err)
		pushed, err = st.PushGroups(ctx)
		if err != nil {
			return nil, err
		}
	} else if pushURL != "" && pushToken != "" {
		if err := st.ReplacePushGroups(ctx, pushed); err != nil {
			return nil, err
		}
	} else {
		pushed, err = st.PushGroups(ctx)
		if err != nil {
			return nil, err
		}
	}
	all := CleanGroups(append(append([]string{}, local...), pushed...))
	if len(all) > maxGroups {
		log.Printf("federation-server: групп %d, беру первые %d", len(all), maxGroups)
		all = all[:maxGroups]
	}
	return all, nil
}

func pull(ctx context.Context, st *Store, q Querier, sink Sink, peer Peer, stream string, since int64, now time.Time, build func(int64) nostr.Filter, own map[string]struct{}) error {
	cursor := since
	for page := 0; page < maxPages; page++ {
		evs, err := q.Query(ctx, peer.Relay, build(cursor))
		if err != nil {
			return err
		}
		if len(evs) == 0 {
			return st.SetCursor(ctx, peer.ID, stream, cursor)
		}
		var maxTs int64
		seenThis := map[string]struct{}{}
		for _, ev := range evs {
			if ev.ID == "" {
				continue
			}
			seenThis[ev.ID] = struct{}{}
			ts := int64(ev.CreatedAt)
			if ts > maxTs {
				maxTs = ts
			}
			if ev.Kind == 10050 && ev.ID != "" {
				if err := indexPulledHome(ctx, st, ev); err != nil {
					return err
				}
			}
			if !Allow(ev, own) {
				continue
			}
			inserted, err := sink.Publish(ctx, ev)
			if err != nil {
				log.Printf("federation-server: публикация %s: %v", ev.ID, err)
				continue
			}
			if inserted {
				if err := st.Remember(ctx, ev.ID, peer.ID, ev.Kind, ts, now.Unix()); err != nil {
					return err
				}
			}
		}
		next := maxTs
		if next < cursor {
			next = cursor
		}
		// Полная страница на одной секунде: сдвигаем границу, иначе цикл стоит.
		if len(evs) >= pageSize && next == cursor {
			next = cursor + 1
		}
		if err := st.SetCursor(ctx, peer.ID, stream, next); err != nil {
			return err
		}
		if len(evs) < pageSize {
			return nil
		}
		cursor = next
	}
	return nil
}

func prune(ctx context.Context, st *Store, del Deleter, now time.Time, history time.Duration) error {
	if del == nil {
		return nil
	}
	ids, err := st.ExpiredGroupIDs(ctx, HistorySince(now, history))
	if err != nil {
		return err
	}
	if len(ids) == 0 {
		return nil
	}
	if err := del.Delete(ctx, ids); err != nil {
		if err == ErrDeleteUnavailable {
			log.Printf("federation-server: чистка %d чужих 445 отложена, нет strfry", len(ids))
			return nil
		}
		return fmt.Errorf("чистка: %w", err)
	}
	return st.Forget(ctx, ids)
}
