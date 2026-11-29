// webhook_crypto.go — криптография канала вебхуков (ТЗ /notify-webhook §5–6):
//   - Sealer: AES-256-GCM для URL, секрета и self-ключа в БД (ключ
//     PUSH_WEBHOOK_KEY из gitignored push-bridge.env, в git его нет);
//   - секрет подписи whsec_… (генерирует мост, показывается владельцу один раз);
//   - подпись доставки v1=HMAC-SHA256(secret, timestamp + "." + body);
//   - метка беседы chat = HMAC-SHA256(secret, h)[:8 байт] — получатель с тем же
//     секретом сопоставит её со своими группами, посторонний — нет;
//   - «тихая подпись своего» (§6.4): тег ["un", …] на своих kind 445.
package pushbridge

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strconv"
)

// Sealer шифрует поля строки webhooks. AAD = pubkey_hash + имя поля: строку
// нельзя «пересадить» другому владельцу или в другое поле копированием в БД.
type Sealer struct {
	aead cipher.AEAD
}

func NewSealer(keyHex string) (*Sealer, error) {
	key, err := hex.DecodeString(keyHex)
	if err != nil {
		return nil, fmt.Errorf("pushbridge: PUSH_WEBHOOK_KEY не hex: %w", err)
	}
	if len(key) != 32 {
		return nil, fmt.Errorf("pushbridge: PUSH_WEBHOOK_KEY должен быть 32 байта (64 hex), получено %d", len(key))
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &Sealer{aead: aead}, nil
}

func (s *Sealer) Seal(pubkeyHash, field string, plain []byte) (string, error) {
	nonce := make([]byte, s.aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	out := s.aead.Seal(nonce, nonce, plain, []byte(pubkeyHash+"|"+field))
	return base64.StdEncoding.EncodeToString(out), nil
}

func (s *Sealer) Open(pubkeyHash, field, sealed string) ([]byte, error) {
	if sealed == "" {
		return nil, nil
	}
	raw, err := base64.StdEncoding.DecodeString(sealed)
	if err != nil {
		return nil, err
	}
	ns := s.aead.NonceSize()
	if len(raw) < ns {
		return nil, errors.New("pushbridge: зашифрованное поле короче nonce")
	}
	return s.aead.Open(nil, raw[:ns], raw[ns:], []byte(pubkeyHash+"|"+field))
}

const webhookSecretPrefix = "whsec_"

func GenerateWebhookSecret() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return webhookSecretPrefix + base64.RawURLEncoding.EncodeToString(b), nil
}

// SignWebhook — значение заголовка X-Ugolok-Signature.
func SignWebhook(secret string, timestamp int64, body []byte) string {
	m := hmac.New(sha256.New, []byte(secret))
	m.Write([]byte(strconv.FormatInt(timestamp, 10)))
	m.Write([]byte("."))
	m.Write(body)
	return "v1=" + hex.EncodeToString(m.Sum(nil))
}

// ChatLabel — непрозрачная метка беседы (§3 вариант А).
func ChatLabel(secret, groupHex string) string {
	m := hmac.New(sha256.New, []byte(secret))
	m.Write([]byte("chat|"))
	m.Write([]byte(groupHex))
	return hex.EncodeToString(m.Sum(nil))[:16]
}

// SelfTagName — имя тега «своего» события. Многобуквенное — strfry такие не
// индексирует, фильтровать по нему #-фильтром нельзя.
const SelfTagName = "un"

// SelfTagValue — значение тега для события kind/target/createdAt под self-ключом
// владельца. Клиент считает то же самое (src/domain/push/self-tag.js):
// hex(HMAC-SHA256(selfKey, "ugolok-notify-self/v1|<kind>|<target>|<created_at>"))[:32].
// selfKey выводится клиентом из приватного ключа (одинаков на всех устройствах
// аккаунта), мосту передаётся только при включённом «не будить на свои».
func SelfTagValue(selfKey []byte, kind int, target string, createdAt int64) string {
	m := hmac.New(sha256.New, selfKey)
	fmt.Fprintf(m, "ugolok-notify-self/v1|%d|%s|%d", kind, target, createdAt)
	return hex.EncodeToString(m.Sum(nil))[:32]
}

// IsOwnEvent — true, если событие несёт тег un, совпадающий с selfKey.
// Сравнение за постоянное время.
func IsOwnEvent(selfKey []byte, ev RelayEvent, target string) bool {
	if len(selfKey) == 0 || ev.CreatedAt == 0 {
		return false
	}
	got, ok := tagValue(ev.Tags, SelfTagName)
	if !ok || len(got) != 32 {
		return false
	}
	want := SelfTagValue(selfKey, ev.Kind, target, ev.CreatedAt)
	return hmac.Equal([]byte(got), []byte(want))
}
