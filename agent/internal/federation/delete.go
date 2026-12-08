package federation

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
)

const deleteBatch = 500

type StrfryDeleter struct {
	Bin        string
	ConfigPath string
	DB         string
}

func (d StrfryDeleter) Delete(ctx context.Context, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	if d.Bin == "" {
		return ErrDeleteUnavailable
	}
	if err := writeDeleteConfig(d.ConfigPath, d.DB); err != nil {
		return err
	}
	return deleteIDs(ctx, d.Bin, d.ConfigPath, ids)
}

func writeDeleteConfig(path, db string) error {
	if path == "" {
		path = "strfry-delete.conf"
	}
	body := fmt.Sprintf("db = \"%s\"\n\ndbParams {\n    maxreaders = 64\n    mapsize = 10995116277760\n}\n", db)
	return os.WriteFile(path, []byte(body), 0o644)
}

func deleteIDs(ctx context.Context, bin, config string, ids []string) error {
	for i := 0; i < len(ids); i += deleteBatch {
		end := i + deleteBatch
		if end > len(ids) {
			end = len(ids)
		}
		filter, err := json.Marshal(map[string]any{"ids": ids[i:end]})
		if err != nil {
			return err
		}
		cmd := exec.CommandContext(ctx, bin, "--config="+config, "delete", "--filter="+string(filter))
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		if err := cmd.Run(); err != nil {
			msg := stderr.String()
			if msg != "" {
				return fmt.Errorf("strfry delete: %w: %s", err, msg)
			}
			return fmt.Errorf("strfry delete: %w", err)
		}
	}
	return nil
}
