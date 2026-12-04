package pairing

import (
	"strings"
	"testing"
)

func TestEncodeDecode_RoundTrip(t *testing.T) {
	original := Code{
		Host:        "203.0.113.42",
		Port:        8443,
		Token:       "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
		Fingerprint: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd",
	}

	encoded, err := Encode(original)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if encoded == "" {
		t.Fatal("encoded pairing code must not be empty")
	}

	decoded, err := Decode(encoded)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if decoded != original {
		t.Fatalf("round-trip mismatch: got %+v, want %+v", decoded, original)
	}
}

func TestEncodeDecode_PushRoundTrip(t *testing.T) {
	original := Code{
		Host:        "203.0.113.42",
		Port:        8443,
		Token:       "t",
		Fingerprint: "f",
		Push:        "https://relay.example.com/push",
	}
	encoded, err := Encode(original)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := Decode(encoded)
	if err != nil {
		t.Fatal(err)
	}
	if decoded != original {
		t.Fatalf("got %+v", decoded)
	}
}

func TestEncode_NotPlainJSON(t *testing.T) {
	// Пейринг-код — компактная строка для QR/копирования, не сырой JSON
	// (который содержит пробелы/фигурные скобки, менее удобен для вставки одной строкой).
	encoded, err := Encode(Code{Host: "h", Port: 1, Token: "t", Fingerprint: "f"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	for _, c := range encoded {
		if c == '{' || c == '"' || c == ' ' {
			t.Fatalf("encoded pairing code %q must be base64, not raw JSON", encoded)
		}
	}
}

func TestDecode_InvalidBase64Rejected(t *testing.T) {
	if _, err := Decode("not-valid-base64!!!"); err == nil {
		t.Fatal("expected error for invalid base64")
	}
}

func TestDecode_ValidBase64ButNotJSONRejected(t *testing.T) {
	// "aGVsbG8" — валидный base64 (RawURLEncoding) для "hello", не JSON.
	if _, err := Decode("aGVsbG8"); err == nil {
		t.Fatal("expected error for base64 that doesn't decode to valid JSON")
	}
}

func TestDecode_EmptyStringRejected(t *testing.T) {
	if _, err := Decode(""); err == nil {
		t.Fatal("expected error for empty string")
	}
}

func TestServiceURL(t *testing.T) {
	got, err := ServiceURL("wss", "relay.example.com")
	if err != nil || got != "wss://relay.example.com" {
		t.Fatalf("relay domain: %q %v", got, err)
	}
	got, err = ServiceURL("https", "files.example.com/")
	if err != nil || got != "https://files.example.com" {
		t.Fatalf("blossom domain: %q %v", got, err)
	}
	got, err = ServiceURL("wss", "wss://relay.example.com/path/")
	if err != nil || got != "wss://relay.example.com/path" {
		t.Fatalf("already a url: %q %v", got, err)
	}
	if _, err := ServiceURL("wss", "https://relay.example.com"); err == nil {
		t.Fatal("чужая схема не должна молча подменяться")
	}
	got, err = ServiceURL("https", "  ")
	if err != nil || got != "" {
		t.Fatalf("empty domain: %q %v", got, err)
	}
	if _, err := ServiceURL("wss", "relay.example.com/extra"); err == nil {
		t.Fatal("домен с путём без схемы — не имя хоста")
	}
}

func TestDescribeEndpoints_HumanLines(t *testing.T) {
	lines := DescribeEndpoints("wss://relay.example.com", "https://files.example.com")
	if len(lines) != 3 {
		t.Fatalf("lines: %#v", lines)
	}
	if !strings.Contains(lines[0], "чтение и запись") || !strings.Contains(lines[0], "wss://relay.example.com") {
		t.Fatalf("relay line: %q", lines[0])
	}
	if !strings.Contains(lines[1], "файлы и вложения") || !strings.Contains(lines[1], "https://files.example.com") {
		t.Fatalf("blossom line: %q", lines[1])
	}
	if !strings.Contains(lines[2], "подставит эти адреса сам") {
		t.Fatalf("fallback line: %q", lines[2])
	}
	if len(DescribeEndpoints("", "")) != 0 {
		t.Fatal("без доменов агент не печатает пустые адреса")
	}
}

func TestEncodeDecode_CarriesRelayAndBlossom(t *testing.T) {
	original := Code{
		Host:        "example.com",
		Port:        443,
		Token:       "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
		Fingerprint: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd",
		Relay:       "wss://relay.example.com",
		Blossom:     "https://files.example.com",
	}
	encoded, err := Encode(original)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := Decode(encoded)
	if err != nil {
		t.Fatal(err)
	}
	if decoded != original {
		t.Fatalf("got %+v", decoded)
	}
	if strings.Contains(decoded.Relay, "203.0.113.42") || strings.Contains(decoded.Blossom, "203.0.113.42") {
		t.Fatal("адреса сервисов не должны строиться из host агента")
	}
	lines := DescribeEndpoints(original.Relay, original.Blossom)
	if len(lines) != 3 {
		t.Fatalf("строк объяснения: %d", len(lines))
	}
}
