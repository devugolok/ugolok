package render

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"text/template"
)

type Config struct {
	RelayDomain    string
	RelayName      string
	BlossomDomain  string
	TurnSecret     string
	TurnRealm      string
	TurnExternalIP string
	// IslandPubkey — публичный ключ острова для NIP-11 info.self. Пусто, пока федерация выключена.
	IslandPubkey string
}

func RenderAll(templatesDir, outputDir string, cfg Config) error {
	if err := os.MkdirAll(outputDir, 0o700); err != nil {
		return fmt.Errorf("failed to create output directory: %w", err)
	}

	matches, err := filepath.Glob(filepath.Join(templatesDir, "*.tmpl"))
	if err != nil {
		return fmt.Errorf("failed to find template files: %w", err)
	}

	for _, path := range matches {
		content, err := os.ReadFile(path)
		if err != nil {
			return fmt.Errorf("failed to read template file %s: %w", path, err)
		}

		tmplName := filepath.Base(path)
		tmpl, err := template.New(tmplName).Parse(string(content))
		if err != nil {
			return fmt.Errorf("failed to parse template file %s: %w", path, err)
		}

		outName := strings.TrimSuffix(tmplName, ".tmpl")
		outPath := filepath.Join(outputDir, outName)
		// 0600 — рендер может содержать секреты (TURN_SECRET и т.п.), тот же
		// принцип, что state/token.hex (auth.LoadOrCreateToken) — не полагаться
		// на дефолт os.Create (обычно 0644 minus umask).
		outFile, err := os.OpenFile(outPath, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
		if err != nil {
			return fmt.Errorf("failed to create output file %s: %w", outPath, err)
		}
		err = tmpl.Execute(outFile, cfg)
		outFile.Close()
		if err != nil {
			return fmt.Errorf("failed to execute template file %s: %w", path, err)
		}
		if err := grantRendered(outPath, outName); err != nil {
			return err
		}
	}

	return nil
}

// grantRendered отдаёт файл пользователю внутри контейнера.
// 0600 root контейнерный uid прочитать не может: strfry и Blossom — 1000,
// coturn — nobody 65534. chown только от root (агент под systemd).
// Секрет TURN остаётся 0400 у coturn, а не 0644 на весь хост.
func grantRendered(path, name string) error {
	mode := os.FileMode(0o600)
	uid, gid := 0, 0
	chown := false
	switch name {
	case "strfry.conf", "blossom-config.yml":
		mode = 0o440
		uid, gid = 1000, 1000
		chown = true
	case "coturn.conf":
		mode = 0o400
		uid, gid = 65534, 65534
		chown = true
	}
	if err := os.Chmod(path, mode); err != nil {
		return fmt.Errorf("права %s: %w", path, err)
	}
	if chown && os.Geteuid() == 0 {
		if err := os.Chown(path, uid, gid); err != nil {
			return fmt.Errorf("владелец %s: %w", path, err)
		}
	}
	return nil
}

// GrantTree отдаёт каталог сертификатов TURN пользователю coturn.
// Каталог 0700 root контейнер не открывает, даже если файл внутри 0644.
func GrantTree(root string, uid, gid int) error {
	if os.Geteuid() != 0 {
		return nil
	}
	return filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if err := os.Chown(path, uid, gid); err != nil {
			return err
		}
		if info.IsDir() {
			return os.Chmod(path, 0o700)
		}
		return os.Chmod(path, 0o400)
	})
}
