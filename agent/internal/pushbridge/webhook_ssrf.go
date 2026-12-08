// webhook_ssrf.go — защита от SSRF (ТЗ §6.1). Адрес вебхука задаёт
// пользователь, поэтому мост не должен стучаться во внутреннюю сеть острова,
// в метаданные облака, на свой же relay и т.п.
//
// Два рубежа:
//  1. ValidateWebhookURL — при регистрации: только https, только порт 443,
//     только имя хоста (не IP-литерал), без userinfo, без запрещённых суффиксов.
//  2. safeDialControl — при КАЖДОМ соединении проверяет уже разрешённый IP.
//     Это закрывает DNS rebinding: имя при регистрации указывало наружу, а при
//     доставке стало указывать на 127.0.0.1 — соединение не откроется.
package pushbridge

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"syscall"
	"time"
)

const MaxWebhookURLLen = 512

var ErrForbiddenAddress = errors.New("pushbridge: адрес вебхука указывает во внутреннюю сеть")

// URLPolicy — настройки оператора (PUSH_WEBHOOK_ALLOW_HOSTS / _DENY_HOSTS).
// Суффиксы сравниваются по границе метки: "ugolok.tech" запрещает и
// "relay.ugolok.tech", но не "notugolok.tech".
type URLPolicy struct {
	AllowHosts []string // если не пуст — разрешены только эти хосты/суффиксы
	DenyHosts  []string
}

func hostMatches(host, pattern string) bool {
	pattern = strings.ToLower(strings.TrimPrefix(strings.TrimSpace(pattern), "."))
	if pattern == "" {
		return false
	}
	return host == pattern || strings.HasSuffix(host, "."+pattern)
}

// ValidateWebhookURL возвращает нормализованный URL или ошибку с короткой
// машинной причиной (уходит клиенту в ответе 400, текста адреса в ней нет).
func ValidateWebhookURL(raw string, pol URLPolicy) (string, error) {
	if len(raw) == 0 || len(raw) > MaxWebhookURLLen {
		return "", errors.New("url-length")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return "", errors.New("url-parse")
	}
	if u.Scheme != "https" {
		return "", errors.New("url-scheme")
	}
	if u.User != nil {
		return "", errors.New("url-userinfo")
	}
	if u.Fragment != "" {
		return "", errors.New("url-fragment")
	}
	if p := u.Port(); p != "" && p != "443" {
		return "", errors.New("url-port")
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host == "" {
		return "", errors.New("url-host")
	}
	if _, err := netip.ParseAddr(host); err == nil {
		return "", errors.New("url-ip-literal")
	}
	if !strings.Contains(host, ".") || host == "localhost" || strings.HasSuffix(host, ".localhost") ||
		strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".internal") || strings.HasSuffix(host, ".lan") ||
		strings.HasSuffix(host, ".home.arpa") {
		return "", errors.New("url-host-internal")
	}
	for _, d := range pol.DenyHosts {
		if hostMatches(host, d) {
			return "", errors.New("url-host-denied")
		}
	}
	if len(pol.AllowHosts) > 0 {
		ok := false
		for _, a := range pol.AllowHosts {
			if hostMatches(host, a) {
				ok = true
				break
			}
		}
		if !ok {
			return "", errors.New("url-host-not-allowed")
		}
	}
	u.Host = host
	if u.Path == "" {
		u.Path = "/"
	}
	return u.String(), nil
}

var forbiddenPrefixes = func() []netip.Prefix {
	list := []string{
		"0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
		"172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16",
		"198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
		"255.255.255.255/32",
		"::/128", "::1/128", "::ffff:0:0/96", "64:ff9b::/96", "64:ff9b:1::/48", "100::/64",
		"2001::/23", "2001:db8::/32", "2002::/16", "fc00::/7", "fe80::/10", "fec0::/10", "ff00::/8",
	}
	out := make([]netip.Prefix, 0, len(list))
	for _, s := range list {
		out = append(out, netip.MustParsePrefix(s))
	}
	return out
}()

// IsForbiddenIP — частные, служебные, loopback, link-local (169.254.169.254 —
// метаданные облака), multicast, документационные, 6to4/Teredo/NAT64 (через
// них можно завернуть внутренний IPv4) и IPv4-mapped IPv6.
func IsForbiddenIP(ip netip.Addr) bool {
	if !ip.IsValid() {
		return true
	}
	if ip.Is4In6() {
		return IsForbiddenIP(ip.Unmap())
	}
	for _, p := range forbiddenPrefixes {
		if p.Contains(ip) {
			return true
		}
	}
	return false
}

// SafeDialControl — та же проверка, что у доставки вебхуков: уже разрешённый
// IP не должен быть внутренним. Федерация вызывает её на исходящем inbox,
// без URLPolicy и без запрета домена ugolok.tech.
func SafeDialControl(network, address string, c syscall.RawConn) error {
	return safeDialControl(network, address, c)
}

func safeDialControl(network, address string, _ syscall.RawConn) error {
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return ErrForbiddenAddress
	}
	ip, err := netip.ParseAddr(host)
	if err != nil || IsForbiddenIP(ip) {
		return ErrForbiddenAddress
	}
	return nil
}

// NewSafeHTTPClient — клиент доставки: без прокси из окружения, без
// редиректов (3xx = ошибка), подключение 5 с, весь запрос 10 с.
// allowInternal=true — ТОЛЬКО для тестов (httptest слушает 127.0.0.1).
func NewSafeHTTPClient(allowInternal bool) *http.Client {
	dialer := &net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}
	if !allowInternal {
		dialer.Control = safeDialControl
	}
	transport := &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			return dialer.DialContext(ctx, network, addr)
		},
		TLSHandshakeTimeout:   5 * time.Second,
		ResponseHeaderTimeout: 10 * time.Second,
		MaxIdleConns:          16,
		IdleConnTimeout:       60 * time.Second,
		ForceAttemptHTTP2:     true,
	}
	return &http.Client{
		Transport: transport,
		Timeout:   10 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

// hostOf — только хост для журнала (путь и query часто содержат токены, §6.2).
func hostOf(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return "?"
	}
	return u.Hostname()
}
