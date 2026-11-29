// webhook_header.go — необязательный заголовок авторизации у вебхука (ТЗ §5.4).
//
// Приёмник (например, триггер-вебхук, который проверяет ключ отправителя в
// заголовке, а не HMAC) получает его на КАЖДОЙ доставке, включая ping.
// HMAC-подпись X-Ugolok-Signature остаётся. Значение — секрет: в БД только
// зашифрованным (Sealer, поле "auth-header"), наружу (GET и др.) не отдаётся —
// только имя и признак «задано».
package pushbridge

import "strings"

const (
	MaxAuthHeaderName  = 64
	MaxAuthHeaderValue = 1024
)

// reservedAuthHeaders — служебные и hop-by-hop заголовки, которые нельзя
// подменять (в нижнем регистре). Плюс префиксы proxy- и x-ugolok-.
var reservedAuthHeaders = map[string]bool{
	"host": true, "content-length": true, "content-type": true, "content-encoding": true,
	"transfer-encoding": true, "connection": true, "upgrade": true, "te": true,
	"trailer": true, "keep-alive": true, "cookie": true, "expect": true, "user-agent": true,
}

func isTokenChar(c byte) bool {
	// RFC 7230 §3.2.6: tchar
	switch {
	case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9':
		return true
	}
	return strings.IndexByte("!#$%&'*+-.^_`|~", c) >= 0
}

// ValidateAuthHeaderName — "" если имя годится, иначе код причины.
func ValidateAuthHeaderName(name string) string {
	if name == "" || len(name) > MaxAuthHeaderName {
		return "bad-header-name"
	}
	for i := 0; i < len(name); i++ {
		if !isTokenChar(name[i]) {
			return "bad-header-name"
		}
	}
	l := strings.ToLower(name)
	if reservedAuthHeaders[l] || strings.HasPrefix(l, "proxy-") || strings.HasPrefix(l, "x-ugolok-") {
		return "reserved-header"
	}
	return ""
}

// ValidateAuthHeaderValue — печатный ASCII (0x20–0x7E), без CR/LF, не пусто.
func ValidateAuthHeaderValue(v string) string {
	if v == "" || len(v) > MaxAuthHeaderValue {
		return "bad-header-value"
	}
	for i := 0; i < len(v); i++ {
		if v[i] < 0x20 || v[i] > 0x7e {
			return "bad-header-value"
		}
	}
	return ""
}
