package turncreds

import (
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base64"
	"net"
	"strconv"
	"time"
)

type Credentials struct {
	Username string   `json:"username"`
	Password string   `json:"password"`
	TTL      int64    `json:"ttl"`
	URIs     []string `json:"uris"`
}

// BrowserTurnURIs — адреса, которые браузер и Android принимают без ручного
// доверия к сертификату. turns: на самоподписанном сертификате coturn (порт
// 5349, CN агента) сюда не входит: WebView отклоняет его, и если это
// единственный путь, медиа звонка не идёт. turn:3478 UDP и TCP сертификат
// не требуют. IPv6 в URI берётся в скобках.
func BrowserTurnURIs(externalIP string) []string {
	host := externalIP
	if ip := net.ParseIP(externalIP); ip != nil && ip.To4() == nil {
		host = "[" + ip.String() + "]"
	}
	return []string{
		"turn:" + host + ":3478?transport=udp",
		"turn:" + host + ":3478?transport=tcp",
	}
}

func Mint(secret []byte, ttl time.Duration, now time.Time, uris []string) Credentials {
	expiry := now.Add(ttl)
	username := strconv.FormatInt(expiry.Unix(), 10)
	mac := hmac.New(sha1.New, secret)
	mac.Write([]byte(username))
	password := base64.StdEncoding.EncodeToString(mac.Sum(nil))
	return Credentials{Username: username, Password: password, TTL: int64(ttl.Seconds()), URIs: uris}
}
