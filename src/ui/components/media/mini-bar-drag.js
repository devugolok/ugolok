// Перетаскивание мини-плеера (.media-mini-bar-shell) за имя файла — мышью
// или пальцем. Сдвиг — CSS-переменные --mini-dx/--mini-dy (translate в
// styles/screens/media.css), поэтому раскладка и FLIP-замеры не ломаются:
// getBoundingClientRect видит уже сдвинутую плашку.
//
// Телефон (плашка во всю ширину, та же граница 30rem, что в CSS): плашка
// ездит только по вертикали и после отпускания «магнитится» к одной из трёх
// зон — низ, середина, верх. Шире — свободно, но не за края окна.
//
// onMove вызывается на каждом шаге (и кадре доводки): видео в свёрнутом виде
// живёт вне плашки и подгоняется под её слот превью по замеру.
// Короткое касание без сдвига остаётся кликом (разворот плеера).

const PHONE = "(max-width: 30rem)";
const TAP_SLOP_PX = 6;
const SNAP_MS = 200;
const STORE_KEY = "ugolok.media.miniPos";

function loadPos() {
	try {
		const p = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
		if (p && typeof p === "object") return p;
	} catch {
		// приватный режим — плашка просто стоит на месте по умолчанию
	}
	return null;
}

function savePos(p) {
	try {
		localStorage.setItem(STORE_KEY, JSON.stringify(p));
	} catch {
		// не критично
	}
}

export function attachMiniDrag(shell, handle, { onMove }) {
	const mq = window.matchMedia(PHONE);
	let dx = 0;
	let dy = 0;
	let drag = null;
	let swallowClick = false;
	let anim = 0;
	// Запомненное положение: на телефоне — зона, шире — сдвиг в пикселях.
	let saved = loadPos();

	function apply() {
		shell.style.setProperty("--mini-dx", `${dx}px`);
		shell.style.setProperty("--mini-dy", `${dy}px`);
		onMove?.();
	}

	// Положение плашки без сдвига (её место по CSS).
	function baseRect() {
		const r = shell.getBoundingClientRect();
		return { left: r.left - dx, top: r.top - dy, width: r.width, height: r.height };
	}

	function margin() {
		return parseFloat(getComputedStyle(shell).insetInlineEnd) || 8;
	}

	function safeTop() {
		return parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--safe-area-inset-top")) || 0;
	}

	function zoneDy(zone) {
		const b = baseRect();
		const m = margin();
		if (zone === "top") return safeTop() + m - b.top;
		if (zone === "center") return (window.innerHeight - b.height) / 2 - b.top;
		return 0;
	}

	function nearestZone() {
		const b = baseRect();
		const mid = b.top + dy + b.height / 2;
		const h = window.innerHeight;
		return mid < h / 3 ? "top" : mid < (2 * h) / 3 ? "center" : "bottom";
	}

	function clampFree(x, y) {
		const b = baseRect();
		const m = margin();
		const minX = m - b.left;
		const maxX = window.innerWidth - m - b.width - b.left;
		const minY = safeTop() + m - b.top;
		const maxY = window.innerHeight - m - b.height - b.top;
		return [Math.min(Math.max(x, minX), Math.max(minX, maxX)), Math.min(Math.max(y, minY), Math.max(minY, maxY))];
	}

	function animateTo(tx, ty) {
		cancelAnimationFrame(anim);
		const fx = dx;
		const fy = dy;
		const t0 = performance.now();
		const step = (now) => {
			const k = Math.min(1, (now - t0) / SNAP_MS);
			const e = 1 - (1 - k) ** 3;
			dx = fx + (tx - fx) * e;
			dy = fy + (ty - fy) * e;
			apply();
			if (k < 1) anim = requestAnimationFrame(step);
		};
		anim = requestAnimationFrame(step);
	}

	// Поставить на запомненное место (при монтировании и смене размера окна).
	function place() {
		if (mq.matches) {
			dx = 0;
			dy = zoneDy(saved?.zone || "bottom");
		} else {
			[dx, dy] = clampFree(saved?.dx || 0, saved?.dy || 0);
		}
		apply();
	}

	function onDown(e) {
		if (e.button > 0) return;
		cancelAnimationFrame(anim);
		drag = { id: e.pointerId, x: e.clientX, y: e.clientY, dx, dy, moved: false };
	}

	function onPointerMove(e) {
		if (!drag || e.pointerId !== drag.id) return;
		const mx = e.clientX - drag.x;
		const my = e.clientY - drag.y;
		if (!drag.moved) {
			if (Math.hypot(mx, my) < TAP_SLOP_PX) return;
			drag.moved = true;
			handle.setPointerCapture?.(e.pointerId);
			shell.classList.add("is-dragging");
		}
		e.preventDefault();
		if (mq.matches) {
			dx = 0;
			dy = drag.dy + my;
		} else {
			[dx, dy] = clampFree(drag.dx + mx, drag.dy + my);
		}
		apply();
	}

	function onUp(e) {
		if (!drag || e.pointerId !== drag.id) return;
		const moved = drag.moved;
		drag = null;
		if (!moved) return;
		swallowClick = true;
		shell.classList.remove("is-dragging");
		if (mq.matches) {
			const zone = nearestZone();
			saved = { ...saved, zone };
			animateTo(0, zoneDy(zone));
		} else {
			saved = { ...saved, dx, dy };
		}
		savePos(saved);
	}

	// Клик после перетаскивания — не разворот: глушим его на плашке в фазе
	// перехвата, до обработчика на имени.
	function onClickCapture(e) {
		if (!swallowClick) return;
		swallowClick = false;
		e.stopPropagation();
		e.preventDefault();
	}

	handle.addEventListener("pointerdown", onDown);
	window.addEventListener("pointermove", onPointerMove, { passive: false });
	window.addEventListener("pointerup", onUp);
	window.addEventListener("pointercancel", onUp);
	shell.addEventListener("click", onClickCapture, true);
	window.addEventListener("resize", place);
	mq.addEventListener("change", place);
	place();

	return () => {
		cancelAnimationFrame(anim);
		handle.removeEventListener("pointerdown", onDown);
		window.removeEventListener("pointermove", onPointerMove);
		window.removeEventListener("pointerup", onUp);
		window.removeEventListener("pointercancel", onUp);
		shell.removeEventListener("click", onClickCapture, true);
		window.removeEventListener("resize", place);
		mq.removeEventListener("change", place);
	};
}
