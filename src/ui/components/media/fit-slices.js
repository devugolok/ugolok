// Сколько чипов помещается в одну строку целиком.
// Хвост уходит в «Ещё»: его ширина резервируется, пока остаётся хотя бы один чип за бортом.
// Критерий — сумма ширин, не число типов.
export function fitSliceCount(widths, available, { gap = 0, moreWidth = 0 } = {}) {
	const n = widths.length;
	if (n === 0 || !(available > 0)) return 0;
	const sum = (k) => {
		let total = 0;
		for (let i = 0; i < k; i++) total += widths[i];
		if (k > 1) total += gap * (k - 1);
		return total;
	};
	if (sum(n) <= available + 0.5) return n;
	let count = 0;
	for (let k = 1; k < n; k++) {
		if (sum(k) + gap + moreWidth <= available + 0.5) count = k;
		else break;
	}
	return count;
}
