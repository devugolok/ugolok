package main

import (
	"context"
	"crypto/tls"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"time"

	"ugolok.tech/agent/internal/auth"
	"ugolok.tech/agent/internal/federation"
	"ugolok.tech/agent/internal/httpapi"
	"ugolok.tech/agent/internal/orchestrator"
	"ugolok.tech/agent/internal/pairing"
	"ugolok.tech/agent/internal/render"
	"ugolok.tech/agent/internal/tlscert"
	"ugolok.tech/agent/internal/turncreds"
)

const turnCredentialsTTL = 12 * time.Hour

// Сколько ждать сертификат Caddy на опубликованном порту, прежде чем
// отказаться печатать пейринг-код. Дольше — и установщик не должен
// успеть решить, что служба так и не запустилась.
const publicCertWait = 3 * time.Minute

// Версия агента — заполняется при сборке (-ldflags "-X main.version=..."),
// "dev" — значение по умолчанию для локальной разработки без флага сборки.
var version = "dev"

func main() {
	stateDir := flag.String("state-dir", "state", "директория для token.hex/cert.pem/key.pem")
	port := flag.Int("port", 8443, "TCP-порт, на котором агент слушает сам (самоподписанный сертификат, его забирает Caddy)")
	publicPort := flag.Int("public-port", 0, "порт в пейринг-коде; 0 значит тот же, что --port. Установщик передаёт 443: снаружи домен с сертификатом Let's Encrypt")
	host := flag.String("host", "", "публичный адрес/домен агента — печатается в пейринг-коде, сам агент его не угадывает")
	composeDir := flag.String("compose-dir", "", "директория с docker-compose.yml/*.tmpl (Этап 63, И2) — пусто = заглушка статуса (совместимость с И1, без docker)")
	relayDomain := flag.String("relay-domain", "", "домен/IP relay (WSS) — подставляется в strfry.conf.tmpl/Caddyfile")
	relayName := flag.String("relay-name", "ugolok-relay", "имя relay в info-блоке strfry.conf")
	blossomDomain := flag.String("blossom-domain", "", "домен/IP Blossom (HTTPS) — подставляется в blossom-config.yml.tmpl/Caddyfile")
	turnRealm := flag.String("turn-realm", "ugolok.local", "TURN realm (coturn.conf.tmpl)")
	turnExternalIP := flag.String("turn-external-ip", "", "публичный IP этого VPS для coturn external-ip (ICE-кандидаты)")
	flag.Parse()

	if *host == "" {
		log.Fatal("--host обязателен (публичный IP/домен этого VPS — агент не умеет угадывать его сам)")
	}
	advertisedPort := *publicPort
	if advertisedPort == 0 {
		advertisedPort = *port
	}
	if advertisedPort == 443 && net.ParseIP(*host) != nil {
		log.Fatal("порт 443 требует домен: на голый IP обычный сертификат не выпускается, Android отвечает Failed to fetch")
	}

	// Домены relay и Blossom не выводятся из --host: у агента это часто IP:8443.
	relayURL, err := pairing.ServiceURL("wss", *relayDomain)
	if err != nil {
		log.Fatal(err)
	}
	blossomURL, err := pairing.ServiceURL("https", *blossomDomain)
	if err != nil {
		log.Fatal(err)
	}

	if err := os.MkdirAll(*stateDir, 0o700); err != nil {
		log.Fatalf("не удалось создать %s: %v", *stateDir, err)
	}

	tokenPath := filepath.Join(*stateDir, "token.hex")
	certPath := filepath.Join(*stateDir, "cert.pem")
	keyPath := filepath.Join(*stateDir, "key.pem")

	_, statErr := os.Stat(tokenPath)
	firstRun := statErr != nil && os.IsNotExist(statErr)

	token, err := auth.LoadOrCreateToken(tokenPath)
	if err != nil {
		log.Fatalf("не удалось загрузить/создать токен: %v", err)
	}

	cert, err := tlscert.LoadOrGenerate(certPath, keyPath)
	if err != nil {
		log.Fatalf("не удалось загрузить/создать TLS-сертификат: %v", err)
	}

	startTime := time.Now()

	var statusFn func() httpapi.Status
	var turnCredsFn func() (turncreds.Credentials, error)
	if *composeDir == "" {
		// И1-совместимость: без --compose-dir агент не трогает docker вовсе.
		statusFn = func() httpapi.Status {
			return httpapi.Status{
				Version:       version,
				UptimeSeconds: int64(time.Since(startTime).Seconds()),
				Relay:         relayURL,
				Blossom:       blossomURL,
				Push:          httpapi.PushURL(*relayDomain),
			}
		}
	} else {
		if *relayDomain == "" || *blossomDomain == "" || *turnExternalIP == "" {
			log.Fatal("--relay-domain, --blossom-domain и --turn-external-ip обязательны при указанном --compose-dir")
		}

		// docker-compose.yml's ${RELAY_DOMAIN}/${BLOSSOM_DOMAIN} — это переменные
		// ОКРУЖЕНИЯ САМОГО docker compose (native-подстановка Compose), ОТДЕЛЬНЫЙ
		// механизм от Go text/template ({{.RelayDomain}} в *.tmpl, см. render.Config
		// ниже) — RealRunner наследует окружение процесса (exec.Cmd.Env == nil),
		// поэтому достаточно Setenv здесь, без отдельного .env файла.
		os.Setenv("RELAY_DOMAIN", *relayDomain)
		os.Setenv("BLOSSOM_DOMAIN", *blossomDomain)
		os.Setenv("AGENT_DOMAIN", *host)

		turnSecretPath := filepath.Join(*stateDir, "turn-secret.hex")
		turnSecret, err := auth.LoadOrCreateToken(turnSecretPath)
		if err != nil {
			log.Fatalf("не удалось загрузить/создать TURN-секрет: %v", err)
		}
		// В coturn.conf попадает hex-строка файла, не сырые байты LoadOrCreateToken.
		// HMAC по сырым байтам coturn отвергает: check_stun_auth не находит креды.
		staticSecret := selfHostTurnSecret(turnSecret)

		islandPub, err := federation.PrepareHost(*composeDir)
		if err != nil {
			log.Fatalf("не удалось подготовить ключ федерации: %v", err)
		}
		renderedDir := filepath.Join(*composeDir, "rendered")
		cfg := render.Config{
			RelayDomain:    *relayDomain,
			RelayName:      *relayName,
			BlossomDomain:  *blossomDomain,
			TurnSecret:     staticSecret,
			TurnRealm:      *turnRealm,
			TurnExternalIP: *turnExternalIP,
			IslandPubkey:   islandPub,
		}
		if err := render.RenderAll(*composeDir, renderedDir, cfg); err != nil {
			log.Fatalf("не удалось отрендерить конфиги compose-бандла: %v", err)
		}

		turnCertsDir := filepath.Join(renderedDir, "turn-certs")
		if err := os.MkdirAll(turnCertsDir, 0o700); err != nil {
			log.Fatalf("не удалось создать %s: %v", turnCertsDir, err)
		}
		if _, err := tlscert.LoadOrGenerate(filepath.Join(turnCertsDir, "cert.pem"), filepath.Join(turnCertsDir, "key.pem")); err != nil {
			log.Fatalf("не удалось загрузить/создать TLS-сертификат TURN: %v", err)
		}
		if err := render.GrantTree(turnCertsDir, 65534, 65534); err != nil {
			log.Fatalf("не удалось отдать сертификаты TURN процессу coturn: %v", err)
		}

		if err := ensureBlossomEnv(filepath.Join(*composeDir, "blossom.env")); err != nil {
			log.Fatalf("не удалось подготовить blossom.env: %v", err)
		}

		if err := runPushSetup(*composeDir, *relayDomain, *blossomDomain); err != nil {
			log.Fatalf("не удалось подготовить push-мост: %v", err)
		}

		if err := orchestrator.ComposeUp(orchestrator.RealRunner, *composeDir); err != nil {
			log.Fatalf("не удалось поднять docker compose стек (%s): %v", *composeDir, err)
		}
		pushURL := httpapi.PushURL(*relayDomain)
		statusFn = func() httpapi.Status {
			services, err := orchestrator.ComposeStatus(orchestrator.RealRunner, *composeDir)
			if err != nil {
				log.Printf("ошибка получения статуса docker compose: %v", err)
				services = nil
			}
			return httpapi.Status{
				Version:       version,
				UptimeSeconds: int64(time.Since(startTime).Seconds()),
				Services:      services,
				Relay:         relayURL,
				Blossom:       blossomURL,
				Push:          pushURL,
			}
		}

		// Не turns:5349: сертификат coturn самоподписанный, браузер и Android его
		// отклоняют. UDP и TCP 3478 работают без этого доверия.
		turnURIs := turncreds.BrowserTurnURIs(*turnExternalIP)
		turnCredsFn = func() (turncreds.Credentials, error) {
			return mintSelfHostTurn(staticSecret, turnCredentialsTTL, time.Now(), turnURIs), nil
		}
	}

	if firstRun {
		fingerprint, err := pairingFingerprint(cert, *host, *port, advertisedPort, nil, publicCertWait)
		if err != nil {
			log.Fatal(err)
		}
		if err := writePairingCode(*host, advertisedPort, auth.EncodeToken(token), fingerprint, relayURL, blossomURL, httpapi.PushURL(*relayDomain)); err != nil {
			log.Fatalf("не удалось закодировать пейринг-код: %v", err)
		}
	}

	mux := httpapi.NewServer(token, statusFn, turnCredsFn)

	server := &http.Server{
		Addr:      net.JoinHostPort("", fmt.Sprintf("%d", *port)),
		Handler:   mux,
		TLSConfig: &tls.Config{Certificates: []tls.Certificate{cert}},
	}

	log.Printf("агент слушает :%d (host=%s)", *port, *host)
	log.Fatal(server.ListenAndServeTLS("", ""))
}

// pairingFingerprint — отпечаток для пейринг-кода.
// Порт в коде совпадает с портом прослушивания: клиент видит локальный
// самоподписанный сертификат, его и кладём.
// Порт другой (установщик передаёт 443): клиент проверяет сертификат
// Caddy на этом порту. Локальный сертификат :8443 туда подставлять нельзя,
// даже если публичный ещё не выпустился.
func pairingFingerprint(local tls.Certificate, host string, listenPort, advertisedPort int, cfg *tls.Config, wait time.Duration) (string, error) {
	if advertisedPort == listenPort {
		return tlscert.Fingerprint(local)
	}
	log.Printf("жду сертификат %s на 127.0.0.1:%d. Самоподписанный сертификат :%d в пейринг-код не кладу", host, advertisedPort, listenPort)
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	fp, err := tlscert.WaitLeafFingerprint(ctx, net.JoinHostPort("127.0.0.1", strconv.Itoa(advertisedPort)), host, cfg, 3*time.Second)
	if err != nil {
		return "", fmt.Errorf("не дождался сертификата %s:%d, который проверяет клиент. Самоподписанный сертификат :%d в код не кладу: %w", host, advertisedPort, listenPort, err)
	}
	return fp, nil
}

func writePairingCode(host string, port int, tokenHex, fingerprint, relayURL, blossomURL, pushURL string) error {
	code, err := pairing.Encode(pairing.Code{
		Host:        host,
		Port:        port,
		Token:       tokenHex,
		Fingerprint: fingerprint,
		Relay:       relayURL,
		Blossom:     blossomURL,
		Push:        pushURL,
	})
	if err != nil {
		return err
	}
	fmt.Println("=== Пейринг-код (вставьте в приложение Уголок при сопряжении, показывается только один раз) ===")
	fmt.Println(code)
	for _, line := range pairing.DescribeEndpoints(relayURL, blossomURL) {
		fmt.Println(line)
	}
	fmt.Println("=================================================================================")
	return nil
}

// selfHostTurnSecret — значение static-auth-secret. Тот же текст, что агент
// пишет в turn-secret.hex и в отрендеренный coturn.conf.
func selfHostTurnSecret(raw []byte) string {
	return auth.EncodeToken(raw)
}

// mintSelfHostTurn подписывает креды ключом coturn, не сырым токеном.
func mintSelfHostTurn(staticSecret string, ttl time.Duration, now time.Time, uris []string) turncreds.Credentials {
	return turncreds.Mint([]byte(staticSecret), ttl, now, uris)
}

// runPushSetup создаёт секреты ntfy и моста до общего compose up.
// Повторный запуск скрипта не вращает уже записанный токен.
func runPushSetup(composeDir, relayDomain, blossomDomain string) error {
	script := filepath.Join(composeDir, "setup-push.sh")
	cmd := exec.Command("bash", script)
	cmd.Dir = composeDir
	cmd.Env = append(os.Environ(),
		"COMPOSE_DIR="+composeDir,
		"RELAY_DOMAIN="+relayDomain,
		"BLOSSOM_DOMAIN="+blossomDomain,
	)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	return cmd.Run()
}

// ensureBlossomEnv создаёт env-файл Blossom с правами 600, если его ещё нет, и
// приводит права существующего к 600 (там окажутся ключи S3, ТЗ-02). Содержимое
// существующего файла не трогает. docker-compose.yml подключает его как env_file,
// поэтому без файла compose up не стартует.
func ensureBlossomEnv(path string) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err == nil {
		defer f.Close()
		_, err = f.WriteString("# Секреты Blossom (ключи S3 и т.п.). Права 600, не коммитить.\n")
		return err
	}
	if !os.IsExist(err) {
		return err
	}
	return os.Chmod(path, 0o600)
}
