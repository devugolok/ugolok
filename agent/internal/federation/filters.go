package federation

import (
	"time"

	"github.com/nbd-wtf/go-nostr"
)

const (
	// IngressIP — адрес из диапазона тестов (RFC 2544). Снаружи через Caddy
	// его не подделать: проверено в NAY-169. Плагин узнаёт по нему федеративный вход.
	IngressIP = "198.18.0.1"

	DefaultHistory = 30 * 24 * time.Hour
	GroupKind      = 445
)

// PublicKinds тянем целиком: профили, ключи устройств, списки relay, MLS.
var PublicKinds = []int{0, 443, 10002, 10050, 10051}

var pageSize = 200

func stamp(sec int64) *nostr.Timestamp {
	t := nostr.Timestamp(sec)
	return &t
}

func PublicFilter(since int64) nostr.Filter {
	kinds := make([]int, len(PublicKinds))
	copy(kinds, PublicKinds)
	return nostr.Filter{Kinds: kinds, Since: stamp(since), Limit: pageSize}
}

func GroupFilter(h string, since int64) nostr.Filter {
	return nostr.Filter{
		Kinds: []int{GroupKind},
		Tags:  nostr.TagMap{"h": []string{h}},
		Since: stamp(since),
		Limit: pageSize,
	}
}

const publicStream = "public"

func groupStream(h string) string { return "h:" + h }
