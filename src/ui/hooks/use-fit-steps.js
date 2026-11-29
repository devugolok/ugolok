import { useLayoutEffect, useRef } from "preact/hooks";

// Компактность «по месту», а не по ширине окна: сколько места нужно ряду, знает
// только сам ряд (подписи переведены на 12 языков, кнопок бывает разное число).
// На каждом изменении размера снимаем все ступени, мерим полный вид и, пока
// overflows(el) говорит «не влезает», добавляем следующую ступень-класс.
// Мера синхронная (до отрисовки), промежуточный вид на экран не попадает.
//
// Классы ставятся мимо Preact (classList): Preact перезаписывает className,
// только когда меняется сам проп, поэтому проверка повторяется после каждого
// рендера (вторая ветка эффекта).
export function useFitSteps(steps, overflows = wrapsLine) {
	const ref = useRef(null);
	const checkRef = useRef(null);
	checkRef.current = () => {
		const el = ref.current;
		if (!el) return;
		for (const cls of steps) el.classList.remove(cls);
		for (const cls of steps) {
			if (!overflows(el)) return;
			el.classList.add(cls);
		}
	};
	// Наблюдатель следует за элементом: ряд может появляться и пропадать
	// (полоса режима — только при выбранном типе), ref меняется между рендерами.
	const roRef = useRef(null);
	const observedRef = useRef(null);
	useLayoutEffect(() => {
		const el = ref.current;
		if (el !== observedRef.current && typeof ResizeObserver !== "undefined") {
			roRef.current ??= new ResizeObserver(() => checkRef.current());
			if (observedRef.current) roRef.current.unobserve(observedRef.current);
			if (el) roRef.current.observe(el);
			observedRef.current = el;
		}
		checkRef.current();
	});
	useLayoutEffect(() => () => roRef.current?.disconnect(), []);
	return ref;
}

// Дети флекс-ряда разъехались на вторую строку: верх кого-то из видимых ниже
// низа первого.
export function wrapsLine(el) {
	const kids = [...el.children].filter((k) => k.getClientRects().length > 0 && k.offsetWidth > 0);
	if (kids.length < 2) return false;
	const firstBottom = kids[0].getBoundingClientRect().bottom;
	return kids.some((k) => k.getBoundingClientRect().top >= firstBottom - 1);
}
