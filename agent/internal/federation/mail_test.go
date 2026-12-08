package federation

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/nbd-wtf/go-nostr"
	"ugolok.tech/agent/internal/pushbridge"
)

func TestValidatePeerURL_AcceptsTestRelay(t *testing.T) {
	raw := "wss://relay.test.ugolok.tech"
	got, err := ValidatePeerURL(raw, []string{raw})
	if err != nil || got != raw {
		t.Fatalf("relay.test.ugolok.tech должен приниматься: %q %v", got, err)
	}
	// Запрет ugolok.tech из вебхуков сюда не перенесён.
	official := "wss://relay.ugolok.tech"
	if _, err := ValidatePeerURL(official, []string{official}); err != nil {
		t.Fatal(err)
	}
	if _, err := ValidatePeerURL("wss://relay.test.ugolok.tech", []string{"wss://naysy.dev"}); err == nil {
		t.Fatal("чужой хост")
	}
	if _, err := ValidatePeerURL("wss://203.0.113.10", []string{"wss://203.0.113.10"}); err == nil {
		t.Fatal("ip")
	}
	if _, err := ValidatePeerURL("https://relay.test.ugolok.tech:8443", []string{"https://relay.test.ugolok.tech:8443"}); err == nil {
		t.Fatal("порт")
	}
	if _, err := ValidatePeerURL("ws://relay.test.ugolok.tech", []string{"ws://relay.test.ugolok.tech"}); err == nil {
		t.Fatal("ws")
	}
	if err := pushbridge.SafeDialControl("tcp", "127.0.0.1:443", nil); err == nil {
		t.Fatal("loopback")
	}
	if err := pushbridge.SafeDialControl("tcp", "1.1.1.1:443", nil); err != nil {
		t.Fatal(err)
	}
}

func TestRetryDelay_MastodonSchedule(t *testing.T) {
	if RetryDelay(1) != 15*time.Second {
		t.Fatal(RetryDelay(1))
	}
	if RetryDelay(2) != 16*time.Second {
		t.Fatal(RetryDelay(2))
	}
	if RetryDelay(3) != 31*time.Second {
		t.Fatal(RetryDelay(3))
	}
	if RetryDelay(17) != 24*time.Hour {
		t.Fatal(RetryDelay(17))
	}
}

func TestResolveHome_PublicRelayBeatsPeer(t *testing.T) {
	peers := []Peer{{ID: "test", Relay: "wss://relay.test.ugolok.tech"}}
	peer, local, known := ResolveHome([]string{"wss://relay.naysy.dev/"}, peers, "wss://relay.naysy.dev", false)
	if !known || !local || peer != "" {
		t.Fatalf("свой %s %v %v", peer, local, known)
	}
	peer, local, known = ResolveHome([]string{"wss://relay.test.ugolok.tech"}, peers, "wss://relay.naysy.dev", false)
	if !known || local || peer != "test" {
		t.Fatalf("пир %s %v %v", peer, local, known)
	}
	_, _, known = ResolveHome(nil, peers, "wss://relay.naysy.dev", true)
	if !known {
		t.Fatal("местная публикация без тега relay тоже свой человек")
	}
}

func TestStoplight_OpensOnTenthFailure(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	now := time.Unix(1_700_000_000, 0)
	for i := 0; i < 9; i++ {
		if err := st.NoteFailure(ctx, "test", now); err != nil {
			t.Fatal(err)
		}
	}
	paused, _, err := st.PeerPaused(ctx, "test", now)
	if err != nil || paused {
		t.Fatalf("ещё рано: %v %v", paused, err)
	}
	if err := st.NoteFailure(ctx, "test", now); err != nil {
		t.Fatal(err)
	}
	paused, until, err := st.PeerPaused(ctx, "test", now)
	if err != nil || !paused || !until.Equal(now.Add(StoplightCooldown)) {
		t.Fatalf("светофор %v %v %v", paused, until, err)
	}
	if err := st.NoteSuccess(ctx, "test"); err != nil {
		t.Fatal(err)
	}
	paused, _, err = st.PeerPaused(ctx, "test", now)
	if err != nil || paused {
		t.Fatal(paused, err)
	}
}

func TestIngestAndDeliver_Once(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	now := time.Unix(1_700_000_000, 0)
	recipient, _ := nostr.GetPublicKey(nostr.GeneratePrivateKey())
	if err := st.NoteHome(ctx, recipient, []string{"wss://relay.test.ugolok.tech"}, now.Unix(), false); err != nil {
		t.Fatal(err)
	}
	ev := signedGift(t, recipient)
	path := filepath.Join(t.TempDir(), "gift.jsonl")
	writeGift(t, path, ev)
	peers := []Peer{{ID: "test", Relay: "wss://relay.test.ugolok.tech", IslandPubkey: "aa"}}
	if err := IngestSpool(ctx, st, path, peers, "wss://relay.naysy.dev", now); err != nil {
		t.Fatal(err)
	}
	post := &scriptPost{status: 200}
	key := islandKey(t)
	if err := DeliverDue(ctx, st, key, peers, now, post, Limits{}, 10); err != nil {
		t.Fatal(err)
	}
	if post.calls != 1 || !strings.Contains(post.url, "relay.test.ugolok.tech/.well-known/ugolok-federation/v1/inbox") {
		t.Fatalf("доставка %d %s", post.calls, post.url)
	}
	req := httptest.NewRequest(http.MethodPost, post.url, nil)
	req.Header.Set("Authorization", post.auth)
	if _, err := pushbridge.VerifyNIP98Body(req, post.url, post.body, true); err != nil {
		t.Fatal(err)
	}
	if err := DeliverDue(ctx, st, key, peers, now, post, Limits{}, 10); err != nil {
		t.Fatal(err)
	}
	if post.calls != 1 {
		t.Fatal("повтор")
	}
}

func TestIngest_LocalStaysPendingUnknownThenPeer(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	now := time.Unix(1_700_000_000, 0)
	local, _ := nostr.GetPublicKey(nostr.GeneratePrivateKey())
	remote, _ := nostr.GetPublicKey(nostr.GeneratePrivateKey())
	if err := st.NoteHome(ctx, local, nil, now.Unix(), true); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "gift.jsonl")
	writeGift(t, path, signedGift(t, local), signedGift(t, remote))
	peers := []Peer{{ID: "test", Relay: "wss://relay.test.ugolok.tech"}}
	if err := IngestSpool(ctx, st, path, peers, "wss://relay.naysy.dev", now); err != nil {
		t.Fatal(err)
	}
	due, err := st.Due(ctx, now.Unix(), 10)
	if err != nil || len(due) != 0 {
		t.Fatal(due, err)
	}
	pending, err := st.Pending(ctx, 10)
	if err != nil || len(pending) != 1 {
		t.Fatal(pending, err)
	}
	if err := st.NoteHome(ctx, remote, []string{"wss://relay.test.ugolok.tech"}, now.Unix(), false); err != nil {
		t.Fatal(err)
	}
	if err := IngestSpool(ctx, st, path, peers, "wss://relay.naysy.dev", now); err != nil {
		t.Fatal(err)
	}
	due, err = st.Due(ctx, now.Unix(), 10)
	if err != nil || len(due) != 1 || due[0].Peer != "test" {
		t.Fatalf("%+v %v", due, err)
	}
}

func TestDeliver_DropsAfter30DaysAndRetriesNetwork(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	now := time.Unix(1_700_000_000, 0)
	recipient, _ := nostr.GetPublicKey(nostr.GeneratePrivateKey())
	ev := signedGift(t, recipient)
	raw, _ := json.Marshal(ev)
	old := now.Add(-31 * 24 * time.Hour).Unix()
	if err := st.Enqueue(ctx, ev.ID, "test", string(raw), old); err != nil {
		t.Fatal(err)
	}
	post := &scriptPost{status: 200}
	peers := []Peer{{ID: "test", Relay: "wss://relay.test.ugolok.tech"}}
	if err := DeliverDue(ctx, st, islandKey(t), peers, now, post, Limits{}, 10); err != nil {
		t.Fatal(err)
	}
	if post.calls != 0 {
		t.Fatal(post.calls)
	}
	fresh := signedGift(t, recipient)
	raw, _ = json.Marshal(fresh)
	if err := st.Enqueue(ctx, fresh.ID, "test", string(raw), now.Unix()); err != nil {
		t.Fatal(err)
	}
	post.err = context.DeadlineExceeded
	if err := DeliverDue(ctx, st, islandKey(t), peers, now, post, Limits{}, 10); err != nil {
		t.Fatal(err)
	}
	if post.calls != 1 {
		t.Fatal(post.calls)
	}
	due, err := st.Due(ctx, now.Add(RetryDelay(1)).Unix(), 10)
	if err != nil || len(due) != 1 || due[0].Attempts != 1 {
		t.Fatalf("%+v %v", due, err)
	}
}

func TestInbox_AcceptsLocalAndRejectsTheRest(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	now := time.Unix(1_700_000_000, 0)
	local, _ := nostr.GetPublicKey(nostr.GeneratePrivateKey())
	other, _ := nostr.GetPublicKey(nostr.GeneratePrivateKey())
	if err := st.NoteHome(ctx, local, nil, now.Unix(), true); err != nil {
		t.Fatal(err)
	}
	sk := nostr.GeneratePrivateKey()
	pk, _ := nostr.GetPublicKey(sk)
	publicURL := "https://relay.naysy.dev/.well-known/ugolok-federation/v1/inbox"
	var published []string
	h := &Inbox{
		st:          st,
		publicURL:   publicURL,
		publicRelay: "wss://relay.naysy.dev",
		peers:       []Peer{{ID: "test", Relay: "wss://relay.test.ugolok.tech", IslandPubkey: pk}},
		limits:      Limits{PeerMinute: 2, PeerDay: 2, RecipientMinute: 2, RecipientDay: 2},
		now:         func() time.Time { return now },
		publish: func(context.Context, nostr.Event) (bool, error) {
			published = append(published, "x")
			return true, nil
		},
	}
	ev := signedGift(t, local)
	if status := postInbox(t, h, sk, publicURL, ev); status != 200 {
		t.Fatal(status)
	}
	if status := postInbox(t, h, sk, publicURL, ev); status != 200 {
		t.Fatal(status)
	}
	if len(published) != 1 {
		t.Fatal(len(published))
	}
	stranger := nostr.GeneratePrivateKey()
	if status := postInbox(t, h, stranger, publicURL, signedGift(t, local)); status != 403 {
		t.Fatal(status)
	}
	if status := postInbox(t, h, sk, publicURL, signedGift(t, other)); status != 403 {
		t.Fatal(status)
	}
	if len(published) != 1 {
		t.Fatal("чужое не публикуется")
	}
	seen, err := st.SeenInbox(ctx, ev.ID)
	if err != nil || !seen {
		t.Fatal(seen, err)
	}
	foreign := signedGift(t, other)
	seen, err = st.SeenInbox(ctx, foreign.ID)
	if err != nil || seen {
		t.Fatal("отклонённый конверт попал в базу")
	}
	// Лимит 2: первый уже занял слот, ещё два новых — третий 429.
	if status := postInbox(t, h, sk, publicURL, signedGift(t, local)); status != 200 {
		t.Fatal(status)
	}
	if status := postInbox(t, h, sk, publicURL, signedGift(t, local)); status != 429 {
		t.Fatal(status)
	}
}

func openTestStore(t *testing.T) *Store {
	t.Helper()
	st, err := OpenStore(filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	return st
}

func islandKey(t *testing.T) Key {
	t.Helper()
	sk := nostr.GeneratePrivateKey()
	pk, err := nostr.GetPublicKey(sk)
	if err != nil {
		t.Fatal(err)
	}
	return Key{Secret: sk, Public: pk}
}

func signedGift(t *testing.T, recipient string) nostr.Event {
	t.Helper()
	ev := nostr.Event{
		Kind:      1059,
		CreatedAt: nostr.Now(),
		Tags:      nostr.Tags{{"p", recipient}},
		Content:   "cipher",
	}
	if err := ev.Sign(nostr.GeneratePrivateKey()); err != nil {
		t.Fatal(err)
	}
	return ev
}

func writeGift(t *testing.T, path string, events ...nostr.Event) {
	t.Helper()
	var b strings.Builder
	for _, ev := range events {
		raw, err := json.Marshal(ev)
		if err != nil {
			t.Fatal(err)
		}
		b.Write(raw)
		b.WriteByte('\n')
	}
	if err := os.WriteFile(path, []byte(b.String()), 0o644); err != nil {
		t.Fatal(err)
	}
}

func postInbox(t *testing.T, h *Inbox, sk, publicURL string, ev nostr.Event) int {
	t.Helper()
	body, err := json.Marshal([]nostr.Event{ev})
	if err != nil {
		t.Fatal(err)
	}
	auth, err := pushbridge.SignNIP98(sk, http.MethodPost, publicURL, body)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, publicURL, strings.NewReader(string(body)))
	req.Header.Set("Authorization", auth)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec.Code
}

type scriptPost struct {
	status int
	err    error
	calls  int
	url    string
	auth   string
	body   []byte
}

func (s *scriptPost) Post(_ context.Context, url string, body []byte, auth string) (int, error) {
	s.calls++
	s.url = url
	s.auth = auth
	s.body = append([]byte(nil), body...)
	return s.status, s.err
}
