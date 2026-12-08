// Ключ острова: secp256k1, файл federation.env, режим 0600.
// В файл и в журнал попадает только публичный ключ. Секрет наружу не пишем.
package federation

import (
	"bufio"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/nbd-wtf/go-nostr"
)

const (
	envSecKey = "FEDERATION_ISLAND_SECKEY"
	envPubKey = "FEDERATION_ISLAND_PUBKEY"
)

type Key struct {
	Secret string
	Public string
}

func ValidPubkey(s string) bool {
	if s == "" {
		return true
	}
	if len(s) != 64 {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

// ReadPubkey читает публичный ключ. Нет файла — пустая строка, не ошибка.
func ReadPubkey(path string) (string, error) {
	k, err := readKey(path)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return k.Public, nil
}

// LoadOrCreate создаёт ключ, если файла ещё нет, и выставляет режим 0600.
func LoadOrCreate(path string) (Key, error) {
	k, err := readKey(path)
	if err == nil {
		if err := os.Chmod(path, 0o600); err != nil {
			return Key{}, err
		}
		return k, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return Key{}, err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return Key{}, err
	}
	sk := nostr.GeneratePrivateKey()
	pk, err := nostr.GetPublicKey(sk)
	if err != nil {
		return Key{}, fmt.Errorf("federation: публичный ключ: %w", err)
	}
	if !ValidPubkey(pk) {
		return Key{}, errors.New("federation: сгенерированный ключ не hex")
	}
	body := envSecKey + "=" + sk + "\n" + envPubKey + "=" + pk + "\n"
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return Key{}, err
	}
	_, werr := f.WriteString(body)
	cerr := f.Close()
	if werr != nil {
		return Key{}, werr
	}
	if cerr != nil {
		return Key{}, cerr
	}
	if err := os.Chmod(path, 0o600); err != nil {
		return Key{}, err
	}
	return Key{Secret: sk, Public: pk}, nil
}

// GrantKey отдаёт каталог и файл пользователю strfry (uid 1000), если агент root.
func GrantKey(dir, path string) error {
	if err := os.Chmod(path, 0o600); err != nil {
		return err
	}
	if os.Geteuid() != 0 {
		return nil
	}
	if err := os.Chown(dir, 1000, 1000); err != nil {
		return err
	}
	return os.Chown(path, 1000, 1000)
}

func readKey(path string) (Key, error) {
	f, err := os.Open(path)
	if err != nil {
		return Key{}, err
	}
	defer f.Close()
	vals := map[string]string{}
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		line = strings.TrimPrefix(line, "export ")
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			return Key{}, errors.New("federation.env: повреждённая строка")
		}
		vals[strings.TrimSpace(k)] = strings.Trim(strings.TrimSpace(v), `"'`)
	}
	if err := sc.Err(); err != nil {
		return Key{}, err
	}
	sk := strings.ToLower(vals[envSecKey])
	pk := strings.ToLower(vals[envPubKey])
	if !ValidPubkey(sk) || sk == "" || !ValidPubkey(pk) || pk == "" {
		return Key{}, errors.New("federation.env: ключ повреждён")
	}
	derived, err := nostr.GetPublicKey(sk)
	if err != nil {
		return Key{}, fmt.Errorf("federation.env: %w", err)
	}
	if derived != pk {
		return Key{}, errors.New("federation.env: публичный ключ не совпадает с секретом")
	}
	return Key{Secret: sk, Public: pk}, nil
}

// WritePluginEnv включает ветку федеративного входа в плагине только когда
// в peers.json есть пир с relay. Пустой файл гасит переменные прошлого запуска.
func WritePluginEnv(path string, enabled bool) error {
	body := ""
	if enabled {
		body = "FEDERATION_INGRESS_IP=" + IngressIP + "\n" +
			"FEDERATION_LOCAL_GROUPS=/app/fed-spool/local-groups.jsonl\n" +
			"FEDERATION_OWN_GROUPS=/app/fed-spool/own-groups.json\n" +
			"FEDERATION_GIFT_SPOOL=/app/fed-spool/gift-1059.jsonl\n"
	}
	return os.WriteFile(path, []byte(body), 0o644)
}

// PrepareHost готовит ключ и env плагина до рендера strfry.conf.
// Без пира с relay ключ не создаётся, info.self остаётся пустым.
func PrepareHost(composeDir string) (string, error) {
	peersPath := filepath.Join(composeDir, "policy-conf", "peers.json")
	has, err := FileHasRelay(peersPath)
	if err != nil {
		return "", err
	}
	envPath := filepath.Join(composeDir, "federation", "federation.env")
	var pub string
	if has {
		k, err := LoadOrCreate(envPath)
		if err != nil {
			return "", err
		}
		if err := GrantKey(filepath.Dir(envPath), envPath); err != nil {
			return "", err
		}
		pub = k.Public
	} else {
		pub, err = ReadPubkey(envPath)
		if err != nil {
			return "", err
		}
	}
	if !ValidPubkey(pub) {
		return "", errors.New("federation: pubkey не hex из 64 символов")
	}
	if err := WritePluginEnv(filepath.Join(composeDir, "federation-plugin.env"), has); err != nil {
		return "", err
	}
	return pub, nil
}

// OwnGroupsFile — снимок набора h для плагина. Секретов в файле нет.
type OwnGroupsFile struct {
	Groups []string `json:"groups"`
}

func WriteOwnGroups(path string, groups []string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	body, err := json.Marshal(OwnGroupsFile{Groups: groups})
	if err != nil {
		return err
	}
	body = append(body, '\n')
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, body, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
