// federation-server тянет с пиров публичные события и kind 445 только своих
// групп и кладёт их в свой relay по внутреннему websocket.
// Без пира с полем relay процесс простаивает и ведёт себя как остров без федерации.
package main

import (
	"context"
	"log"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"ugolok.tech/agent/internal/federation"
)

func main() {
	cfg := federation.Config{
		PeersPath:     envOr("FEDERATION_PEERS", "/app/policy-conf/peers.json"),
		EnvPath:       envOr("FEDERATION_ENV", "/app/federation/federation.env"),
		DBPath:        envOr("FEDERATION_DB", "/app/federation/state.db"),
		RelayURL:      envOr("FEDERATION_RELAY_URL", "ws://relay:7777"),
		IngressIP:     envOr("FEDERATION_INGRESS_IP", federation.IngressIP),
		PushURL:       os.Getenv("FEDERATION_PUSH_GROUPS_URL"),
		PushToken:     os.Getenv("PUSH_INTERNAL_TOKEN"),
		JournalPath:   envOr("FEDERATION_JOURNAL", "/app/fed-spool/local-groups.jsonl"),
		OwnGroupsPath: envOr("FEDERATION_OWN_GROUPS", "/app/fed-spool/own-groups.json"),
		StrfryBin:     os.Getenv("FEDERATION_STRFRY_BIN"),
		StrfryDB:      envOr("FEDERATION_STRFRY_DB", "/strfry-db/"),
		StrfryConfig:  envOr("FEDERATION_STRFRY_CONFIG", "/app/federation/strfry-delete.conf"),
		GiftSpool:     envOr("FEDERATION_GIFT_SPOOL", "/app/fed-spool/gift-1059.jsonl"),
		InboxAddr:     envOr("FEDERATION_INBOX_ADDR", ":8092"),
		PublicRelay:   os.Getenv("FEDERATION_PUBLIC_RELAY"),
		Interval:      time.Duration(envInt("FEDERATION_INTERVAL_SECONDS", 30)) * time.Second,
		History:       time.Duration(envInt("FEDERATION_HISTORY_DAYS", 30)) * 24 * time.Hour,
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	if err := federation.Run(ctx, cfg); err != nil && ctx.Err() == nil {
		log.Fatal(err)
	}
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func envInt(key string, fallback int) int {
	v := os.Getenv(key)
	if v == "" {
		return fallback
	}
	n, err := strconv.Atoi(v)
	if err != nil || n < 0 {
		log.Fatalf("federation-server: %s=%q не число", key, v)
	}
	return n
}
