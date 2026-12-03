// Порция заливки файла (NAY-57). Не формула chunkSizeFor: та для 120 МиБ
// даёт 64 КиБ и 1920 запросов, если каждый кусок — отдельный блоб.
// 2 МиБ — середина разрешённого диапазона 1–4 МиБ.
// 120 МиБ → 60 запросов. Накладные ~0,4 с на запрос (замер 11.10.2026)
// дают около 24 с сверху, а не четверть часа. Обрыв переотправляет
// не больше одного куска: 2 МиБ на канале 26 КиБ/с — около 80 с,
// таймаут куска при запасе 8 КиБ/с — 256 с. Сервер на Range держит
// блоб целиком (контейнер 512 МиБ ронял чтение файла до 300 МиБ),
// поэтому кусок заливки и кусок чтения — одна и та же цифра.
export const UPLOAD_PIECE_BYTES = 2 * 1024 * 1024;

export function chunkSizeFor(size) {
  if (size <= 0) return 65536;
  const raw = Math.sqrt(67 * size);
  const n = Math.round(Math.log2(raw));
  let candidate = Math.pow(2, n);
  return candidate < 65536 ? 65536 : candidate > 4194304 ? 4194304 : candidate;
}

export function orderUploads(files) {
  return [...files].sort((a, b) => a.size - b.size);
}
