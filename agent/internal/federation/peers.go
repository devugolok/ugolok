package federation

import (
	"encoding/json"
	"errors"
	"os"
	"strings"
)

// Peer — запись peers.json. Зеркало смотрит на url, федерация — на relay.
type Peer struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	URL          string `json:"url"`
	Relay        string `json:"relay"`
	IslandPubkey string `json:"islandPubkey"`
	Kinds        []int  `json:"kinds"`
}

type peersFile struct {
	Peers []Peer `json:"peers"`
}

// LoadPeers читает policy-conf/peers.json. Нет файла — пустой список.
func LoadPeers(path string) ([]Peer, error) {
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return nil, nil
	}
	var f peersFile
	if err := json.Unmarshal(raw, &f); err != nil {
		return nil, err
	}
	return f.Peers, nil
}

// FederationPeers — пиры, у которых задан relay. Остальные остаются зеркалом.
func FederationPeers(peers []Peer) []Peer {
	var out []Peer
	for _, p := range peers {
		p.Relay = strings.TrimSpace(p.Relay)
		p.IslandPubkey = strings.ToLower(strings.TrimSpace(p.IslandPubkey))
		if p.Relay == "" {
			continue
		}
		if p.ID == "" {
			p.ID = p.Relay
		}
		out = append(out, p)
	}
	return out
}

// FileHasRelay сообщает, нужно ли включать федерацию на этом острове.
func FileHasRelay(path string) (bool, error) {
	peers, err := LoadPeers(path)
	if err != nil {
		return false, err
	}
	return len(FederationPeers(peers)) > 0, nil
}
