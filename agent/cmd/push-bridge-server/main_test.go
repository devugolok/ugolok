package main

import "testing"

func TestCORSAllowListKeepsAppOrigin(t *testing.T) {
	// Так задано на острове: одна строка с сайтом. Раньше она заменяла весь
	// список, и оболочка Android (https://localhost) не проходила предзапрос.
	got := corsAllowList("https://ugolok.tech")
	for _, origin := range []string{
		"https://localhost",
		"https://ugolok.tech",
		"https://test.ugolok.tech",
		"tauri://localhost",
		"http://tauri.localhost",
		"https://tauri.localhost",
	} {
		if !got[origin] {
			t.Fatalf("origin %q выпал из списка", origin)
		}
	}

	extra := corsAllowList("https://ugolok.tech, https://extra.example")
	if !extra["https://extra.example"] || !extra["https://localhost"] {
		t.Fatalf("дописанный origin не добавился или вытеснил оболочку: %v", extra)
	}

	bare := corsAllowList("")
	if !bare["https://localhost"] || bare["https://extra.example"] {
		t.Fatalf("пустая переменная должна оставить только встроенные адреса: %v", bare)
	}
}
