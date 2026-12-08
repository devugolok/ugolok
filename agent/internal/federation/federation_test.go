package federation

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/nbd-wtf/go-nostr"
)

func TestLoadOrCreate_Mode600AndStable(t *testing.T) {
	path := filepath.Join(t.TempDir(), "federation", "federation.env")
	k, err := LoadOrCreate(path)
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("режим %o, жду 0600", info.Mode().Perm())
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), k.Secret) == false || strings.Contains(string(raw), "BEGIN") {
		t.Fatal("секрет должен лежать одной строкой hex, без постороннего формата")
	}
	again, err := LoadOrCreate(path)
	if err != nil || again.Secret != k.Secret || again.Public != k.Public {
		t.Fatalf("повторный запуск сменил ключ: %+v %v", again, err)
	}
	if !ValidPubkey(k.Public) {
		t.Fatal(k.Public)
	}
}

func TestPrepareHost_NoPeersNoKey(t *testing.T) {
	dir := t.TempDir()
	pub, err := PrepareHost(dir)
	if err != nil {
		t.Fatal(err)
	}
	if pub != "" {
		t.Fatal(pub)
	}
	if _, err := os.Stat(filepath.Join(dir, "federation", "federation.env")); !os.IsNotExist(err) {
		t.Fatal("без пиров ключ создаваться не должен")
	}
	body, err := os.ReadFile(filepath.Join(dir, "federation-plugin.env"))
	if err != nil || len(body) != 0 {
		t.Fatalf("плагин должен быть выключен: %q %v", body, err)
	}
}

func TestPrepareHost_RelayCreatesKey(t *testing.T) {
	dir := t.TempDir()
	conf := filepath.Join(dir, "policy-conf")
	if err := os.MkdirAll(conf, 0o755); err != nil {
		t.Fatal(err)
	}
	peers := `{"peers":[{"id":"n","url":"wss://mirror.example","relay":"wss://naysy.dev","islandPubkey":"aa"}]}`
	if err := os.WriteFile(filepath.Join(conf, "peers.json"), []byte(peers), 0o644); err != nil {
		t.Fatal(err)
	}
	pub, err := PrepareHost(dir)
	if err != nil || !ValidPubkey(pub) || pub == "" {
		t.Fatal(pub, err)
	}
	body, err := os.ReadFile(filepath.Join(dir, "federation-plugin.env"))
	if err != nil || !strings.Contains(string(body), "FEDERATION_INGRESS_IP="+IngressIP) {
		t.Fatalf("env плагина: %q %v", body, err)
	}
}

func TestAllowAndFilters(t *testing.T) {
	own := ownSet([]string{"g1"})
	pub := nostr.Event{ID: "p", Kind: 0}
	if !Allow(pub, own) {
		t.Fatal("профиль")
	}
	ok445 := nostr.Event{ID: "a", Kind: 445, Tags: nostr.Tags{{"h", "g1"}}}
	if !Allow(ok445, own) {
		t.Fatal("своя группа")
	}
	bad := nostr.Event{ID: "b", Kind: 445, Tags: nostr.Tags{{"h", "g2"}}}
	if Allow(bad, own) {
		t.Fatal("чужая группа")
	}
	if Allow(nostr.Event{ID: "c", Kind: 1}, own) {
		t.Fatal("чужой kind")
	}
	f := PublicFilter(0)
	if len(f.Kinds) != 5 || f.Limit != pageSize {
		t.Fatalf("%+v", f)
	}
	g := GroupFilter("g1", 10)
	if g.Kinds[0] != 445 || g.Tags["h"][0] != "g1" || int64(*g.Since) != 10 {
		t.Fatalf("%+v", g)
	}
}

func TestJournalOffset(t *testing.T) {
	path := filepath.Join(t.TempDir(), "local-groups.jsonl")
	if err := os.WriteFile(path, []byte("{\"h\":\"g1\",\"t\":1}\n{\"h\":\"g1\",\"t\":2}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gs, next, err := ReadJournal(path, 0)
	if err != nil || len(gs) != 1 || gs[0] != "g1" || next == 0 {
		t.Fatalf("%v %d %v", gs, next, err)
	}
	gs, next2, err := ReadJournal(path, next)
	if err != nil || len(gs) != 0 || next2 != next {
		t.Fatalf("повтор: %v %d %v", gs, next2, err)
	}
}

func TestCycle_OwnGroupsOnlyAndPrune(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	st, err := OpenStore(filepath.Join(dir, "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	journal := filepath.Join(dir, "local-groups.jsonl")
	if err := os.WriteFile(journal, []byte("{\"h\":\"g1\",\"t\":1}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1_700_000_000, 0)
	old := now.Add(-31 * 24 * time.Hour).Unix()
	fresh := now.Add(-time.Hour).Unix()
	peer := Peer{ID: "n", Relay: "wss://naysy.dev", IslandPubkey: "ab"}
	q := &fakeQ{self: "ab", events: []nostr.Event{
		{ID: "profile", Kind: 0, CreatedAt: nostr.Timestamp(old)},
		{ID: "own-old", Kind: 445, CreatedAt: nostr.Timestamp(old), Tags: nostr.Tags{{"h", "g1"}}},
		{ID: "own-new", Kind: 445, CreatedAt: nostr.Timestamp(fresh), Tags: nostr.Tags{{"h", "g1"}}},
		{ID: "foreign", Kind: 445, CreatedAt: nostr.Timestamp(fresh), Tags: nostr.Tags{{"h", "g2"}}},
		{ID: "note", Kind: 1, CreatedAt: nostr.Timestamp(fresh)},
	}}
	sink := &fakeSink{}
	del := &fakeDel{}
	ownPath := filepath.Join(dir, "own-groups.json")
	if err := Cycle(ctx, st, q, sink, del, []Peer{peer}, now, DefaultHistory, journal, ownPath, "", ""); err != nil {
		t.Fatal(err)
	}
	got := map[string]bool{}
	for _, id := range sink.ids {
		got[id] = true
	}
	if !got["profile"] || !got["own-old"] || !got["own-new"] || got["foreign"] || got["note"] {
		t.Fatalf("опубликовано %v", sink.ids)
	}
	if len(del.ids) != 1 || del.ids[0] != "own-old" {
		t.Fatalf("к удалению %v", del.ids)
	}
	left, err := st.ExpiredGroupIDs(ctx, HistorySince(now, DefaultHistory))
	if err != nil || len(left) != 0 {
		t.Fatalf("после чистки в журнале %v %v", left, err)
	}
	kept, err := st.ExpiredGroupIDs(ctx, now.Unix()+1)
	if err != nil {
		t.Fatal(err)
	}
	foundNew := false
	for _, id := range kept {
		if id == "own-new" {
			foundNew = true
		}
		if id == "profile" {
			t.Fatal("профиль не должен быть в журнале удаления 445")
		}
	}
	if !foundNew {
		t.Fatal("свежий 445 должен остаться в журнале")
	}
	raw, err := os.ReadFile(ownPath)
	if err != nil || !strings.Contains(string(raw), "g1") || strings.Contains(string(raw), "pubkey") {
		t.Fatalf("own-groups: %s %v", raw, err)
	}
	var sawGroup, sawPublic bool
	for _, f := range q.filters {
		if len(f.Kinds) == 1 && f.Kinds[0] == 445 {
			sawGroup = true
			if f.Tags["h"][0] != "g1" {
				t.Fatal(f.Tags)
			}
			if int64(*f.Since) != HistorySince(now, DefaultHistory) {
				t.Fatalf("догон since %d", *f.Since)
			}
		}
		if len(f.Kinds) == len(PublicKinds) {
			sawPublic = true
		}
	}
	if !sawGroup || !sawPublic {
		t.Fatalf("фильтры %+v", q.filters)
	}
}

func TestCycle_SkipsPeerWhenSelfMismatches(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	st, err := OpenStore(filepath.Join(dir, "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	q := &fakeQ{self: "ff", events: []nostr.Event{{ID: "profile", Kind: 0}}}
	sink := &fakeSink{}
	peer := Peer{ID: "n", Relay: "wss://naysy.dev", IslandPubkey: "ab"}
	if err := Cycle(ctx, st, q, sink, nil, []Peer{peer}, time.Now(), DefaultHistory, filepath.Join(dir, "missing.jsonl"), filepath.Join(dir, "own.json"), "", ""); err != nil {
		t.Fatal(err)
	}
	if len(q.filters) != 0 || len(sink.ids) != 0 {
		t.Fatalf("тяга при несовпавшем ключе: %d %v", len(q.filters), sink.ids)
	}
}

func TestDeleteIDs_FilterArg(t *testing.T) {
	dir := t.TempDir()
	script := filepath.Join(dir, "strfry")
	logPath := filepath.Join(dir, "args")
	body := "#!/bin/sh\nprintf '%s\\n' \"$@\" >> " + logPath + "\n"
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	err := StrfryDeleter{Bin: script, ConfigPath: filepath.Join(dir, "c.conf"), DB: "/strfry-db/"}.Delete(context.Background(), []string{"aa", "bb"})
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "delete") || !strings.Contains(string(raw), `"ids":["aa","bb"]`) {
		t.Fatalf("args: %s", raw)
	}
	if err := (StrfryDeleter{}).Delete(context.Background(), []string{"aa"}); err != ErrDeleteUnavailable {
		t.Fatal(err)
	}
}

func TestStore_PushAndLocalUnion(t *testing.T) {
	ctx := context.Background()
	st, err := OpenStore(filepath.Join(t.TempDir(), "s.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if err := st.AddLocalGroups(ctx, []string{"g1", "g1"}, 1); err != nil {
		t.Fatal(err)
	}
	if err := st.ReplacePushGroups(ctx, []string{"g2"}); err != nil {
		t.Fatal(err)
	}
	local, err := st.LocalGroups(ctx)
	if err != nil || len(local) != 1 || local[0] != "g1" {
		t.Fatal(local, err)
	}
	push, err := st.PushGroups(ctx)
	if err != nil || len(push) != 1 || push[0] != "g2" {
		t.Fatal(push, err)
	}
}

type fakeQ struct {
	self    string
	events  []nostr.Event
	filters []nostr.Filter
}

func (f *fakeQ) FetchSelf(context.Context, string) (string, error) { return f.self, nil }

func (f *fakeQ) Query(_ context.Context, _ string, filter nostr.Filter) ([]nostr.Event, error) {
	f.filters = append(f.filters, filter)
	var out []nostr.Event
	for _, ev := range f.events {
		if !kindOK(filter.Kinds, ev.Kind) {
			continue
		}
		if hs := filter.Tags["h"]; len(hs) > 0 {
			match := false
			for _, tag := range ev.Tags {
				if len(tag) >= 2 && tag[0] == "h" && tag[1] == hs[0] {
					match = true
				}
			}
			if !match {
				continue
			}
		}
		out = append(out, ev)
	}
	return out, nil
}

func kindOK(kinds []int, kind int) bool {
	if len(kinds) == 0 {
		return true
	}
	for _, k := range kinds {
		if k == kind {
			return true
		}
	}
	return false
}

type fakeSink struct{ ids []string }

func (s *fakeSink) Publish(_ context.Context, ev nostr.Event) (bool, error) {
	s.ids = append(s.ids, ev.ID)
	return true, nil
}

type fakeDel struct{ ids []string }

func (d *fakeDel) Delete(_ context.Context, ids []string) error {
	d.ids = append(d.ids, ids...)
	return nil
}
