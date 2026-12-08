package federation

import (
	"context"
	"log"
	"net/http"
	"time"

	"github.com/nbd-wtf/go-nostr"
)

type Config struct {
	PeersPath     string
	EnvPath       string
	DBPath        string
	RelayURL      string
	IngressIP     string
	PushURL       string
	PushToken     string
	JournalPath   string
	OwnGroupsPath string
	StrfryBin     string
	StrfryDB      string
	StrfryConfig  string
	GiftSpool     string
	InboxAddr     string
	PublicRelay   string
	Interval      time.Duration
	History       time.Duration
}

// Run крутит циклы, пока контекст жив. Без пиров с relay ничего не создаёт
// и к relay не подключается.
func Run(ctx context.Context, cfg Config) error {
	if cfg.Interval <= 0 {
		cfg.Interval = 30 * time.Second
	}
	if cfg.History <= 0 {
		cfg.History = DefaultHistory
	}
	if cfg.IngressIP == "" {
		cfg.IngressIP = IngressIP
	}
	var st *Store
	var idle bool
	var loggedKey bool
	var inbox *Inbox
	for {
		if err := ctx.Err(); err != nil {
			if st != nil {
				st.Close()
			}
			return err
		}
		peers, err := LoadPeers(cfg.PeersPath)
		if err != nil {
			log.Printf("federation-server: peers: %v", err)
			if !sleep(ctx, cfg.Interval) {
				return ctx.Err()
			}
			continue
		}
		fed := FederationPeers(peers)
		if len(fed) == 0 {
			if !idle {
				log.Printf("federation-server: нет пиров с relay — простаиваю, ключ не создаю")
				idle = true
			}
			if !sleep(ctx, cfg.Interval) {
				return ctx.Err()
			}
			continue
		}
		idle = false
		key, err := LoadOrCreate(cfg.EnvPath)
		if err != nil {
			log.Printf("federation-server: ключ: %v", err)
			if !sleep(ctx, cfg.Interval) {
				return ctx.Err()
			}
			continue
		}
		if !loggedKey {
			log.Printf("federation-server: pubkey острова %s", key.Public)
			loggedKey = true
		}
		if st == nil {
			st, err = OpenStore(cfg.DBPath)
			if err != nil {
				log.Printf("federation-server: база: %v", err)
				if !sleep(ctx, cfg.Interval) {
					return ctx.Err()
				}
				continue
			}
		}
		if inbox == nil && cfg.InboxAddr != "" {
			inbox = startInbox(ctx, cfg, st)
		}
		if inbox != nil {
			publicURL, err := InboxPublicURL(cfg.PublicRelay)
			if err != nil {
				publicURL = ""
			}
			inbox.SetState(fed, cfg.PublicRelay, publicURL)
		}
		own := &OwnRelay{URL: cfg.RelayURL, IngressIP: cfg.IngressIP}
		if err := own.Connect(ctx); err != nil {
			log.Printf("federation-server: свой relay: %v", err)
		} else {
			now := time.Now()
			err = Cycle(ctx, st, &Net{}, own, StrfryDeleter{
				Bin:        cfg.StrfryBin,
				ConfigPath: cfg.StrfryConfig,
				DB:         cfg.StrfryDB,
			}, fed, now, cfg.History, cfg.JournalPath, cfg.OwnGroupsPath, cfg.PushURL, cfg.PushToken)
			own.Close()
			if err != nil {
				log.Printf("federation-server: цикл: %v", err)
			}
			if err := IndexLocalHomes(ctx, st, &Net{}, cfg.RelayURL); err != nil {
				log.Printf("federation-server: свои 10050: %v", err)
			}
		}
		if err := IngestSpool(ctx, st, cfg.GiftSpool, fed, cfg.PublicRelay, time.Now()); err != nil {
			log.Printf("federation-server: spool: %v", err)
		}
		if err := DeliverDue(ctx, st, key, fed, time.Now(), HTTPPoster{}, Limits{}, 20); err != nil {
			log.Printf("federation-server: доставка: %v", err)
		}
		if !sleep(ctx, cfg.Interval) {
			st.Close()
			return ctx.Err()
		}
	}
}

func startInbox(ctx context.Context, cfg Config, st *Store) *Inbox {
	inbox := &Inbox{
		st:  st,
		now: time.Now,
		publish: func(ctx context.Context, ev nostr.Event) (bool, error) {
			own := &OwnRelay{URL: cfg.RelayURL, IngressIP: cfg.IngressIP}
			if err := own.Connect(ctx); err != nil {
				return false, err
			}
			defer own.Close()
			return own.Publish(ctx, ev)
		},
	}
	srv := &http.Server{Addr: cfg.InboxAddr, Handler: inbox}
	go func() {
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Printf("federation-server: inbox: %v", err)
		}
	}()
	go func() {
		<-ctx.Done()
		shut, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(shut)
	}()
	log.Printf("federation-server: inbox слушает %s", cfg.InboxAddr)
	return inbox
}

func sleep(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}
