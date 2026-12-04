package tlscert

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"os"
	"time"
)

func bothFilesExist(certPath, keyPath string) (bool, error) {
	for _, p := range []string{certPath, keyPath} {
		if _, err := os.Stat(p); err != nil {
			if os.IsNotExist(err) {
				return false, nil
			}
			return false, err
		}
	}
	return true, nil
}

func LoadOrGenerate(certPath, keyPath string) (tls.Certificate, error) {
	exist, err := bothFilesExist(certPath, keyPath)
	if err != nil {
		return tls.Certificate{}, err
	}
	if exist {
		return tls.LoadX509KeyPair(certPath, keyPath)
	}

	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, err
	}

	template := x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "ugolok-agent"},
		NotBefore:             time.Now(),
		NotAfter:              time.Now().AddDate(10, 0, 0),
		KeyUsage:              x509.KeyUsageKeyEncipherment | x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
	}

	derBytes, err := x509.CreateCertificate(rand.Reader, &template, &template, &priv.PublicKey, priv)
	if err != nil {
		return tls.Certificate{}, err
	}

	certPemBlock := &pem.Block{Type: "CERTIFICATE", Bytes: derBytes}
	if err := os.WriteFile(certPath, pem.EncodeToMemory(certPemBlock), 0o600); err != nil {
		return tls.Certificate{}, err
	}

	keyDER, err := x509.MarshalECPrivateKey(priv)
	if err != nil {
		return tls.Certificate{}, err
	}
	keyPemBlock := &pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}
	if err := os.WriteFile(keyPath, pem.EncodeToMemory(keyPemBlock), 0o600); err != nil {
		return tls.Certificate{}, err
	}

	return tls.LoadX509KeyPair(certPath, keyPath)
}

func Fingerprint(cert tls.Certificate) (string, error) {
	if len(cert.Certificate) == 0 {
		return "", errors.New("empty certificate")
	}
	sum := sha256.Sum256(cert.Certificate[0])
	return hex.EncodeToString(sum[:]), nil
}

// LeafFingerprint — SHA-256 листового сертификата, который TLS-сервер на addr
// показывает для serverName. Клиент на порту 443 проверяет именно его.
// addr может быть 127.0.0.1:443: SNI и проверка имени идут по serverName,
// чтобы не зависеть от того, открывается ли с VPS его собственный публичный IP.
// cfg == nil — обычные корневые сертификаты системы. Иначе cfg копируется,
// пустой ServerName заменяется на serverName.
func LeafFingerprint(ctx context.Context, addr, serverName string, cfg *tls.Config) (string, error) {
	if serverName == "" {
		return "", errors.New("пустое имя сервера")
	}
	dialCfg := &tls.Config{ServerName: serverName, MinVersion: tls.VersionTLS12}
	if cfg != nil {
		dialCfg = cfg.Clone()
		if dialCfg.ServerName == "" {
			dialCfg.ServerName = serverName
		}
	}
	conn, err := (&tls.Dialer{Config: dialCfg}).DialContext(ctx, "tcp", addr)
	if err != nil {
		return "", err
	}
	defer conn.Close()
	tlsConn, ok := conn.(*tls.Conn)
	if !ok {
		return "", errors.New("соединение без TLS")
	}
	peers := tlsConn.ConnectionState().PeerCertificates
	if len(peers) == 0 || len(peers[0].Raw) == 0 {
		return "", errors.New("сервер не показал сертификат")
	}
	sum := sha256.Sum256(peers[0].Raw)
	return hex.EncodeToString(sum[:]), nil
}

// WaitLeafFingerprint повторяет LeafFingerprint, пока сертификат не
// пройдёт проверку или не кончится ctx. У Let's Encrypt пауза между
// попытками — пока Caddy ещё выпускает сертификат. На самоподписанный
// сертификат агента эта функция не подменяется: без проверки цепочки
// она не возвращает отпечаток.
func WaitLeafFingerprint(ctx context.Context, addr, serverName string, cfg *tls.Config, pause time.Duration) (string, error) {
	if pause <= 0 {
		pause = 3 * time.Second
	}
	var last error
	for {
		fp, err := LeafFingerprint(ctx, addr, serverName, cfg)
		if err == nil {
			return fp, nil
		}
		last = err
		if ctx.Err() != nil {
			return "", fmt.Errorf("%w: %v", ctx.Err(), last)
		}
		timer := time.NewTimer(pause)
		select {
		case <-ctx.Done():
			timer.Stop()
			return "", fmt.Errorf("%w: %v", ctx.Err(), last)
		case <-timer.C:
		}
	}
}
