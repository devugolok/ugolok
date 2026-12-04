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
	"math/big"
	"net"
	"testing"
	"time"
)

func mintServerCert(t *testing.T, dnsName string) (tls.Certificate, string) {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: dnsName},
		DNSNames:              []string{dnsName},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &priv.PublicKey, priv)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(der)
	cert := tls.Certificate{Certificate: [][]byte{der}, PrivateKey: priv}
	return cert, hex.EncodeToString(sum[:])
}

func serveTLS(t *testing.T, cert tls.Certificate) string {
	t.Helper()
	ln, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{Certificates: []tls.Certificate{cert}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go holdTLS(conn)
		}
	}()
	return ln.Addr().String()
}

// Handshake на tls.Listener ленивый: сразу Close обрывает клиента, пока он читает сертификат.
func holdTLS(conn net.Conn) {
	defer conn.Close()
	if tc, ok := conn.(*tls.Conn); ok {
		_ = tc.Handshake()
	}
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	buf := make([]byte, 1)
	_, _ = conn.Read(buf)
}

func TestLeafFingerprint_IsServedLeafNotAnotherCert(t *testing.T) {
	cert, want := mintServerCert(t, "example.com")
	_, other := mintServerCert(t, "example.com")
	if want == other {
		t.Fatal("два сертификата не должны совпасть")
	}
	addr := serveTLS(t, cert)
	leaf, err := x509.ParseCertificate(cert.Certificate[0])
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(leaf)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	got, err := LeafFingerprint(ctx, addr, "example.com", &tls.Config{RootCAs: pool})
	if err != nil {
		t.Fatal(err)
	}
	if got != want {
		t.Fatalf("отпечаток %s, у листа %s", got, want)
	}
}

func TestLeafFingerprint_RejectsNameMismatch(t *testing.T) {
	cert, _ := mintServerCert(t, "example.com")
	addr := serveTLS(t, cert)
	leaf, err := x509.ParseCertificate(cert.Certificate[0])
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(leaf)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := LeafFingerprint(ctx, addr, "other.example", &tls.Config{RootCAs: pool}); err == nil {
		t.Fatal("чужое имя не должно давать отпечаток")
	}
}

func TestWaitLeafFingerprint_ReturnsServedLeaf(t *testing.T) {
	cert, want := mintServerCert(t, "example.com")
	addr := serveTLS(t, cert)
	leaf, err := x509.ParseCertificate(cert.Certificate[0])
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(leaf)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	got, err := WaitLeafFingerprint(ctx, addr, "example.com", &tls.Config{RootCAs: pool}, 50*time.Millisecond)
	if err != nil {
		t.Fatal(err)
	}
	if got != want {
		t.Fatalf("отпечаток %s, у листа %s", got, want)
	}
}

func TestWaitLeafFingerprint_StopsWhenContextEnds(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	if _, err := WaitLeafFingerprint(ctx, "127.0.0.1:1", "example.com", nil, time.Second); err == nil {
		t.Fatal("закрытый порт не должен вернуть отпечаток")
	}
}
