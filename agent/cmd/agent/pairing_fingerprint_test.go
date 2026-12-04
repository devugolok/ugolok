package main

import (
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
	"strconv"
	"testing"
	"time"
)

func mintLeaf(t *testing.T, dnsName string) (tls.Certificate, string, *x509.CertPool) {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		SerialNumber:          big.NewInt(2),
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
	cert := tls.Certificate{Certificate: [][]byte{der}, PrivateKey: priv, Leaf: nil}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(leaf)
	return cert, hex.EncodeToString(sum[:]), pool
}

func TestPairingFingerprint_SamePortUsesLocalCert(t *testing.T) {
	local, localFP, _ := mintLeaf(t, "agent.local")
	got, err := pairingFingerprint(local, "agent.local", 8443, 8443, nil, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if got != localFP {
		t.Fatalf("локальный отпечаток %s, получили %s", localFP, got)
	}
}

func TestPairingFingerprint_PublicPortUsesServedCert(t *testing.T) {
	local, localFP, _ := mintLeaf(t, "agent.local")
	public, publicFP, pool := mintLeaf(t, "example.com")
	if localFP == publicFP {
		t.Fatal("отпечатки не должны совпасть")
	}
	ln, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{Certificates: []tls.Certificate{public}})
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				if tc, ok := c.(*tls.Conn); ok {
					_ = tc.Handshake()
				}
				_ = c.SetDeadline(time.Now().Add(5 * time.Second))
				buf := make([]byte, 1)
				_, _ = c.Read(buf)
			}(conn)
		}
	}()
	_, portStr, err := net.SplitHostPort(ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil {
		t.Fatal(err)
	}
	got, err := pairingFingerprint(local, "example.com", 8443, port, &tls.Config{RootCAs: pool}, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if got != publicFP {
		t.Fatalf("нужен отпечаток порта %d (%s), не локальный %s, получили %s", port, publicFP, localFP, got)
	}
	if got == localFP {
		t.Fatal("в код попал самоподписанный сертификат порта прослушивания")
	}
}

func TestPairingFingerprint_DoesNotFallBackToLocal(t *testing.T) {
	local, localFP, _ := mintLeaf(t, "agent.local")
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	_, portStr, err := net.SplitHostPort(ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	ln.Close()
	port, err := strconv.Atoi(portStr)
	if err != nil {
		t.Fatal(err)
	}
	_, err = pairingFingerprint(local, "example.com", 8443, port, nil, 300*time.Millisecond)
	if err == nil {
		t.Fatal("закрытый порт не должен дать отпечаток")
	}
	if err.Error() == localFP {
		t.Fatal("ошибка не должна подменяться локальным отпечатком")
	}
}
