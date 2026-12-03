package pairing

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
)

type Code struct {
	Host        string `json:"host"`
	Port        int    `json:"port"`
	Token       string `json:"token"`
	Fingerprint string `json:"fingerprint"`
	// Relay и Blossom — полные URL (wss:// и https://). Пустые у старого кода:
	// host агента часто сырой IP:8443, из него домены не выводятся.
	Relay   string `json:"relay,omitempty"`
	Blossom string `json:"blossom,omitempty"`
	// Push — https://<relay-домен>/push. Старые коды поля не имеют.
	Push string `json:"push,omitempty"`
}

// ServiceURL собирает URL сервиса из домена инстанса. scheme — wss для relay
// и https для Blossom. Пустой domain даёт пустую строку. Уже готовый URL
// принимается только со своей схемой: чужую схему не подменяем.
func ServiceURL(scheme, domain string) (string, error) {
	domain = strings.TrimRight(strings.TrimSpace(domain), "/")
	if domain == "" {
		return "", nil
	}
	if scheme != "wss" && scheme != "https" {
		return "", fmt.Errorf("схема %q не используется для relay/blossom", scheme)
	}
	if strings.Contains(domain, "://") {
		u, err := url.Parse(domain)
		if err != nil || u.Host == "" || u.Scheme != scheme {
			return "", fmt.Errorf("адрес %q: нужна схема %s://", domain, scheme)
		}
		path := strings.TrimRight(u.EscapedPath(), "/")
		return scheme + "://" + u.Host + path, nil
	}
	if strings.ContainsAny(domain, " \t/?#") {
		return "", fmt.Errorf("домен %q не похож на имя хоста", domain)
	}
	return scheme + "://" + domain, nil
}

// DescribeEndpoints — строки первого вывода агента: что это за адрес и
// в какое поле приложения его ставить.
func DescribeEndpoints(relayURL, blossomURL string) []string {
	var lines []string
	if relayURL != "" {
		lines = append(lines, "Relay — чтение и запись сообщений. В приложении это список Relay-серверов, галочки «чтение» и «запись»: "+relayURL)
	}
	if blossomURL != "" {
		lines = append(lines, "Blossom — файлы и вложения. В приложении это список Blossom-серверов, затем «Сделать активным»: "+blossomURL)
	}
	if relayURL != "" || blossomURL != "" {
		lines = append(lines, "После сопряжения «Свой сервер» клиент подставит эти адреса сам. Если не подставил — вставьте их в эти поля вручную.")
	}
	return lines
}

func Encode(c Code) (string, error) {
	data, err := json.Marshal(c)
	if err != nil {
		return "", err
	}
	encoded := base64.RawURLEncoding.EncodeToString(data)
	return encoded, nil
}

func Decode(s string) (Code, error) {
	decoded, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return Code{}, err
	}
	var c Code
	err = json.Unmarshal(decoded, &c)
	if err != nil {
		return Code{}, err
	}
	return c, nil
}
