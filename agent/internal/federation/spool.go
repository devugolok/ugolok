package federation

import (
	"bufio"
	"os"
)

// ReadGiftSpool читает до limit полных строк JSONL, начиная со смещения.
// Неполная последняя строка остаётся за смещением. Нет файла — пусто.
func ReadGiftSpool(path string, offset int64, limit int) (lines []string, next int64, err error) {
	if limit <= 0 {
		limit = 200
	}
	f, err := os.Open(path)
	if errorsIsNotExist(err) {
		return nil, offset, nil
	}
	if err != nil {
		return nil, offset, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, offset, err
	}
	if offset < 0 || offset > info.Size() {
		offset = 0
	}
	if _, err := f.Seek(offset, 0); err != nil {
		return nil, offset, err
	}
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), 512*1024)
	var consumed int64
	for sc.Scan() {
		line := sc.Text()
		consumed += int64(len(line)) + 1
		if line != "" {
			lines = append(lines, line)
		}
		if len(lines) >= limit {
			break
		}
	}
	if err := sc.Err(); err != nil {
		return nil, offset, err
	}
	next = offset + consumed
	if next > info.Size() {
		next = info.Size()
	}
	return lines, next, nil
}
