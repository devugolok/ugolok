// Package pushbridge — мост между relay (путь записи strfry) и push-сервером
// ntfy. ТЗ: PROCESS-DOCS/NATIVE-APPS/TZ-PUSH-ANDROID.md, П1.2.
//
// nip98.go — проверка авторизации NIP-98 (kind 27235) для эндпоинтов
// регистрации (ИП4: регистрировать/менять/удалять push для pubkey может
// только владелец ключа). go-nostr v0.30.0 (уже используется форком Blossom,
// server/blossom/blossom-src/go.mod) не содержит пакета nip98 в этой версии —
// проверка реализована вручную поверх nostr.Event, благо она короткая: разобрать
// base64 в событие, проверить kind/u/method/время, проверить подпись.
package pushbridge

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/nbd-wtf/go-nostr"
)

const nip98Kind = 27235

// nip98ClockSkew — допуск по времени для created_at события авторизации.
// NIP-98 не фиксирует точное число; 60с — типичное значение у référence-реализаций
// (достаточно для сетевой задержки, мало для повторного использования старого
// токена атакующим).
const nip98ClockSkew = 60 * time.Second

// NIP98 причины отказа — для журнала (turncreds-server пишет причину 401, чтобы
// отличать «клиент не подписал» от «часы уехали» и «подписал другой URL»).
const (
	NIP98ReasonMissing        = "missing"
	NIP98ReasonMalformed      = "malformed"
	NIP98ReasonWrongKind      = "wrong-kind"
	NIP98ReasonExpired        = "expired"
	NIP98ReasonURLMismatch    = "url-mismatch"
	NIP98ReasonMethodMismatch = "method-mismatch"
	NIP98ReasonBadSig         = "bad-sig"
	NIP98ReasonPayload        = "payload-mismatch"
)

// NIP98Error — отказ VerifyNIP98. Error() — прежний текст (вызывающие и тесты
// сравнивают его), Reason — машинная причина, SignedURL — тег u из события (только
// для url-mismatch; не секрет: это адрес, который клиент подписал).
type NIP98Error struct {
	Reason    string
	SignedURL string
	msg       string
	cause     error
}

func (e *NIP98Error) Error() string { return e.msg }
func (e *NIP98Error) Unwrap() error { return e.cause }

func nip98Err(reason, msg string, cause error) *NIP98Error {
	return &NIP98Error{Reason: reason, msg: msg, cause: cause}
}

// NIP98Reason — причина отказа или "unknown" для ошибки не из VerifyNIP98.
func NIP98Reason(err error) string {
	var e *NIP98Error
	if errors.As(err, &e) {
		return e.Reason
	}
	return "unknown"
}

// VerifyNIP98 проверяет заголовок Authorization: Nostr <base64 kind:27235 event>
// по NIP-98: kind, тег "u" (полный URL запроса), тег "method", свежесть
// created_at, корректность подписи. При успехе возвращает hex-pubkey автора.
//
// fullURL — точный URL, каким его видит клиент (схема+хост+путь), должен
// совпадать байт-в-байт с тегом "u" — так требует NIP-98; передаётся вызывающим,
// не восстанавливается из r.URL (сервер стоит за Caddy, r.URL не знает о https/
// внешнем хосте).
func VerifyNIP98(r *http.Request, fullURL string) (pubkey string, err error) {
	pubkey, _, err = verifyNIP98Event(r, fullURL)
	return pubkey, err
}

// SignNIP98 собирает заголовок Authorization для POST с телом.
// Тег payload — hex sha256 тела, как ждёт VerifyNIP98Body.
func SignNIP98(privKey, method, fullURL string, body []byte) (string, error) {
	sum := sha256.Sum256(body)
	evt := nostr.Event{
		Kind:      nip98Kind,
		CreatedAt: nostr.Now(),
		Tags: nostr.Tags{
			{"u", fullURL},
			{"method", method},
			{"payload", hex.EncodeToString(sum[:])},
		},
	}
	if err := evt.Sign(privKey); err != nil {
		return "", err
	}
	raw, err := json.Marshal(evt)
	if err != nil {
		return "", err
	}
	return "Nostr " + base64.StdEncoding.EncodeToString(raw), nil
}

// VerifyNIP98Body — VerifyNIP98 плюс проверка тега "payload" (NIP-98:
// hex sha256 тела). requirePayload=true — тег обязателен при непустом теле
// (вебхук: без него перехваченный заголовок можно повторить с другим URL
// в теле в пределах 60 с). requirePayload=false — тег проверяется, только
// если клиент его прислал (обратная совместимость /push/register со старыми
// Android-сборками).
func VerifyNIP98Body(r *http.Request, fullURL string, body []byte, requirePayload bool) (string, error) {
	pubkey, evt, err := verifyNIP98Event(r, fullURL)
	if err != nil {
		return "", err
	}
	tag := evt.Tags.GetFirst([]string{"payload"})
	if tag == nil {
		if requirePayload && len(body) > 0 {
			return "", nip98Err(NIP98ReasonPayload, "nip98: нет тега payload", nil)
		}
		return pubkey, nil
	}
	sum := sha256.Sum256(body)
	if !strings.EqualFold(tag.Value(), hex.EncodeToString(sum[:])) {
		return "", nip98Err(NIP98ReasonPayload, "nip98: тег payload не совпадает с телом", nil)
	}
	return pubkey, nil
}

func verifyNIP98Event(r *http.Request, fullURL string) (pubkey string, evtOut *nostr.Event, err error) {
	authHeader := r.Header.Get("Authorization")
	const prefix = "Nostr "
	if !strings.HasPrefix(authHeader, prefix) {
		return "", nil, nip98Err(NIP98ReasonMissing, "nip98: заголовок Authorization отсутствует или не Nostr-схемы", nil)
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(authHeader, prefix))
	if err != nil {
		return "", nil, nip98Err(NIP98ReasonMalformed, fmt.Sprintf("nip98: base64 невалиден: %v", err), err)
	}

	var evt nostr.Event
	if err := json.Unmarshal(raw, &evt); err != nil {
		return "", nil, nip98Err(NIP98ReasonMalformed, fmt.Sprintf("nip98: событие не JSON: %v", err), err)
	}

	if evt.Kind != nip98Kind {
		return "", nil, nip98Err(NIP98ReasonWrongKind, fmt.Sprintf("nip98: kind=%d, ожидался %d", evt.Kind, nip98Kind), nil)
	}

	skew := time.Since(evt.CreatedAt.Time())
	if skew < 0 {
		skew = -skew
	}
	if skew > nip98ClockSkew {
		return "", nil, nip98Err(NIP98ReasonExpired, fmt.Sprintf("nip98: created_at вне допуска (%s)", skew), nil)
	}

	uTag := evt.Tags.GetFirst([]string{"u"})
	if uTag == nil || uTag.Value() != fullURL {
		e := nip98Err(NIP98ReasonURLMismatch, "nip98: тег u не совпадает с URL запроса", nil)
		if uTag != nil {
			e.SignedURL = uTag.Value()
		}
		return "", nil, e
	}
	methodTag := evt.Tags.GetFirst([]string{"method"})
	if methodTag == nil || !strings.EqualFold(methodTag.Value(), r.Method) {
		return "", nil, nip98Err(NIP98ReasonMethodMismatch, "nip98: тег method не совпадает с HTTP-методом", nil)
	}

	ok, err := evt.CheckSignature()
	if err != nil {
		return "", nil, nip98Err(NIP98ReasonBadSig, fmt.Sprintf("nip98: подпись невалидна: %v", err), err)
	}
	if !ok {
		return "", nil, nip98Err(NIP98ReasonBadSig, "nip98: подпись не совпадает", nil)
	}

	return evt.PubKey, &evt, nil
}

// HashPubkey — необратимый хеш pubkey для хранения/поиска (ИП3: pubkey в
// открытом виде в моcте не хранится без необходимости). Сопоставление входящих
// событий (тег p) с регистрациями делается тем же хешированием обеих сторон —
// равенство хешей эквивалентно равенству исходных значений, обратимость не нужна.
func HashPubkey(pubkeyHex string) string {
	h := sha256.Sum256([]byte(strings.ToLower(pubkeyHex)))
	return hex.EncodeToString(h[:])
}
