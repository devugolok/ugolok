package federation

import (
	"bufio"
	"encoding/json"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/nbd-wtf/go-nostr"
)

const maxGroupLen = 1024

type journalLine struct {
	H string `json:"h"`
	T int64  `json:"t"`
}

// CleanGroups оставляет уникальные непустые h без перевода строки.
func CleanGroups(in []string) []string {
	seen := map[string]struct{}{}
	var out []string
	for _, g := range in {
		g = strings.TrimSpace(g)
		if g == "" || len(g) > maxGroupLen || strings.ContainsAny(g, "\r\n") {
			continue
		}
		if _, ok := seen[g]; ok {
			continue
		}
		seen[g] = struct{}{}
		out = append(out, g)
	}
	sort.Strings(out)
	return out
}

// ReadJournal читает новые строки с байтового смещения.
// Неполная последняя строка остаётся за смещением до следующего дописывания.
func ReadJournal(path string, offset int64) (groups []string, next int64, err error) {
	f, err := os.Open(path)
	if errorsIsNotExist(err) {
		return nil, offset, nil
	}
	if err != nil {
		return nil, offset, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, offset, err
	}
	if offset < 0 || offset > info.Size() {
		offset = 0
	}
	if _, err := f.Seek(offset, 0); err != nil {
		return nil, offset, err
	}
	sc := bufio.NewScanner(f)
	var consumed int64
	for sc.Scan() {
		line := sc.Text()
		consumed += int64(len(line)) + 1
		var row journalLine
		if json.Unmarshal([]byte(line), &row) != nil {
			continue
		}
		groups = append(groups, row.H)
	}
	if err := sc.Err(); err != nil {
		return nil, offset, err
	}
	next = offset + consumed
	if next > info.Size() {
		next = info.Size()
	}
	return CleanGroups(groups), next, nil
}

func errorsIsNotExist(err error) bool {
	return os.IsNotExist(err)
}

// GroupIDs — значения тега h события.
func GroupIDs(ev nostr.Event) []string {
	var out []string
	for _, tag := range ev.Tags {
		if len(tag) >= 2 && tag[0] == "h" {
			out = append(out, tag[1])
		}
	}
	return CleanGroups(out)
}

// Allow — что федерация имеет право положить в свой relay.
// Публичные kind целиком. 445 — только если каждый h из набора своих групп.
func Allow(ev nostr.Event, own map[string]struct{}) bool {
	switch ev.Kind {
	case 0, 443, 10002, 10050, 10051:
		return ev.ID != ""
	case 445:
		hs := GroupIDs(ev)
		if len(hs) == 0 || ev.ID == "" {
			return false
		}
		for _, h := range hs {
			if _, ok := own[h]; !ok {
				return false
			}
		}
		return true
	default:
		return false
	}
}

func ownSet(groups []string) map[string]struct{} {
	m := make(map[string]struct{}, len(groups))
	for _, g := range groups {
		m[g] = struct{}{}
	}
	return m
}

// HistorySince — нижняя граница догона новой группы.
func HistorySince(now time.Time, window time.Duration) int64 {
	if window <= 0 {
		window = DefaultHistory
	}
	return now.Add(-window).Unix()
}
