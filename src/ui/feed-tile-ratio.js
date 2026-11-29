// Плитка картинки в ленте канала (серия правок 5, 2026-10-10): картинка
// любой пропорции должна выглядеть аккуратно. В пределах "нормы" — от 4:5
// (портрет, как в соцсетях) до 1.91:1 (панорама) — плитка берёт настоящую
// пропорцию, и картинка видна целиком, без обрезки. За пределами (1:10,
// скриншот длинной переписки, узкая полоса) плитка упирается в границу, а
// картинка вписывается целиком поверх своей же размытой копии.
//
// Чистая функция: ширина/высота -> {ratio, fit}. Нет размеров — квадрат,
// как было до загрузки.
export const TILE_RATIO_MIN = 4 / 5;
export const TILE_RATIO_MAX = 1.91;

export function feedTileRatio(width, height) {
	if (!(width > 0) || !(height > 0)) return { ratio: 1, fit: "cover" };
	const natural = width / height;
	if (natural < TILE_RATIO_MIN) return { ratio: TILE_RATIO_MIN, fit: "contain" };
	if (natural > TILE_RATIO_MAX) return { ratio: TILE_RATIO_MAX, fit: "contain" };
	return { ratio: natural, fit: "cover" };
}
