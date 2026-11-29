// webhook_names.go — подписи бесед от получателя (ТЗ §3.1, вариант Н1).
//
// По отдельному флажку владельца клиент передаёт мосту chat_names: {h: имя} —
// имя собеседника из своих локальных контактов. Мост хранит карту только
// зашифрованной (Sealer, поле "chat_names") и в доставке type:"message" кладёт
// chat_names рядом с chats (тот же порядок, "" — имени нет). Имена никогда не
// пишутся в лог и не отдаются через GET (там только флажок и число). Выключение
// флажка удаляет карту. Отправитель и push-forward.mjs не меняются.
package pushbridge

import (
	"encoding/hex"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	MaxChatNames      = 200 // записей в карте
	MaxChatNameRunes  = 64  // символов в одном имени
	chatNameGroupSize = 32  // h — 32 байта (64 hex)
)

// ValidateChatName — "" если имя годно: непустое, не длиннее 64 символов,
// валидный UTF-8, без управляющих и bidi-символов (подмена направления текста
// в чужом интерфейсе), без пробелов по краям.
func ValidateChatName(name string) bool {
	if name == "" || !utf8.ValidString(name) || utf8.RuneCountInString(name) > MaxChatNameRunes {
		return false
	}
	if strings.TrimSpace(name) != name {
		return false
	}
	for _, r := range name {
		if unicode.IsControl(r) || isBidiControl(r) || r == '\u2028' || r == '\u2029' {
			return false
		}
	}
	return true
}

func isBidiControl(r rune) bool {
	return (r >= '\u202A' && r <= '\u202E') || (r >= '\u2066' && r <= '\u2069') || r == '\u200E' || r == '\u200F' || r == '\u061C'
}

func validChatNameKey(h string) bool {
	if len(h) != chatNameGroupSize*2 || strings.ToLower(h) != h {
		return false
	}
	_, err := hex.DecodeString(h)
	return err == nil
}

// ValidateChatNames — причина отказа или "".
func ValidateChatNames(m map[string]string) string {
	if len(m) > MaxChatNames {
		return "too-many-chat-names"
	}
	for h, n := range m {
		if !validChatNameKey(h) || !ValidateChatName(n) {
			return "bad-chat-names"
		}
	}
	return ""
}

// pruneChatNames — оставить только беседы из текущего списка групп: имена
// чатов, о которых мост не уведомляет, ему незачем хранить.
func pruneChatNames(m map[string]string, groups []string) map[string]string {
	if len(m) == 0 {
		return nil
	}
	in := make(map[string]bool, len(groups))
	for _, g := range groups {
		in[g] = true
	}
	out := map[string]string{}
	for h, n := range m {
		if in[h] {
			out[h] = n
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// chatNamesFor — имена для меток chats (тот же порядок). nil, если ни одного
// имени нет или флажок выключен. Метка = ChatLabel(secret, h), поэтому
// сопоставление считается здесь по текущему секрету.
func chatNamesFor(wh *Webhook, chats []string) []string {
	if wh == nil || !wh.ChatNamesOn || len(wh.ChatNames) == 0 || len(chats) == 0 {
		return nil
	}
	byLabel := make(map[string]string, len(wh.ChatNames))
	for h, n := range wh.ChatNames {
		byLabel[ChatLabel(wh.Secret, h)] = n
	}
	out := make([]string, len(chats))
	found := false
	for i, c := range chats {
		if n, ok := byLabel[c]; ok {
			out[i] = n
			found = true
		}
	}
	if !found {
		return nil
	}
	return out
}
