package federation

import (
	"errors"
	"net/netip"
	"net/url"
	"strings"
)

const inboxPath = "/.well-known/ugolok-federation/v1/inbox"

// ValidatePeerURL пускает только адрес, который оператор сам вписал в peers.json.
// Схема wss или https, порт только 443, имя хоста, не IP.
// Список allowed — точные URL из peers (relay). Совпадение по хосту и схеме
// после срезания завершающего слэша, не по суффиксу.
// Запрет ugolok.tech из вебхуков сюда не переносится: иначе relay.test.ugolok.tech
// нельзя было бы указать пиром.
func ValidatePeerURL(raw string, allowed []string) (string, error) {
	u, err := parsePublicURL(raw)
	if err != nil {
		return "", err
	}
	norm := canonical(u)
	for _, a := range allowed {
		au, aerr := parsePublicURL(a)
		if aerr != nil {
			continue
		}
		if canonical(au) == norm {
			return norm, nil
		}
	}
	return "", errors.New("url-not-peer")
}

// InboxPublicURL — HTTPS inbox на том же хосте, что публичный relay.
func InboxPublicURL(relay string) (string, error) {
	u, err := parsePublicURL(relay)
	if err != nil {
		return "", err
	}
	switch u.Scheme {
	case "wss", "https":
		u.Scheme = "https"
	default:
		return "", errors.New("url-scheme")
	}
	u.Path = inboxPath
	u.RawQuery = ""
	u.Fragment = ""
	return u.String(), nil
}

func parsePublicURL(raw string) (*url.URL, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" || len(raw) > 512 {
		return nil, errors.New("url-length")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return nil, errors.New("url-parse")
	}
	if u.Scheme != "wss" && u.Scheme != "https" {
		return nil, errors.New("url-scheme")
	}
	if u.User != nil {
		return nil, errors.New("url-userinfo")
	}
	if u.Fragment != "" || u.RawQuery != "" {
		return nil, errors.New("url-extra")
	}
	if p := u.Port(); p != "" && p != "443" {
		return nil, errors.New("url-port")
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host == "" || !strings.Contains(host, ".") {
		return nil, errors.New("url-host")
	}
	if _, err := netip.ParseAddr(host); err == nil {
		return nil, errors.New("url-ip-literal")
	}
	u.Host = host
	return u, nil
}

func canonical(u *url.URL) string {
	path := strings.TrimRight(u.Path, "/")
	return u.Scheme + "://" + u.Host + path
}

func relayHost(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return ""
	}
	return strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
}
