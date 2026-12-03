import { test } from "node:test";
import assert from "node:assert/strict";
import { extractVideoPosterCapture, posterSeekTimes, isNearUniformDark, isDarkImageUrl } from "../src/ui/media/extract-video-poster.js";

function rgba(pixels, fn) {
	const data = new Uint8ClampedArray(pixels * 4);
	for (let p = 0; p < pixels; p++) {
		const [r, g, b] = fn(p);
		data[p * 4] = r;
		data[p * 4 + 1] = g;
		data[p * 4 + 2] = b;
		data[p * 4 + 3] = 255;
	}
	return data;
}

// Двойник <video>: readyState и requestVideoFrameCallback управляемые; кадр по времени
// задаётся frameAt(t) -> "dark" | "ok"; canvas.getImageData отдаёт пиксели последнего кадра.
function adapters({ duration = 109, frameAt = () => "ok", readyStateAfterSeek = 4, rvfc = true, fireLoadedData = true } = {}) {
	let lastFrame = "ok";
	const seeks = [];
	const makeVideo = () => {
		const listeners = {};
		const video = {
			muted: false,
			playsInline: false,
			preload: "",
			src: "",
			duration,
			videoWidth: 720,
			videoHeight: 1280,
			readyState: 1,
			addEventListener: (name, cb) => {
				(listeners[name] ??= []).push(cb);
			},
			removeEventListener: () => {},
		};
		if (rvfc) video.requestVideoFrameCallback = (cb) => queueMicrotask(() => cb(0, {}));
		Object.defineProperty(video, "currentTime", {
			get() {
				return this._t;
			},
			set(v) {
				this._t = v;
				seeks.push(v);
				lastFrame = frameAt(v);
				queueMicrotask(() => {
					video.readyState = readyStateAfterSeek;
					for (const cb of listeners.seeked ?? []) cb();
					if (fireLoadedData) setTimeout(() => {
						video.readyState = 4;
						for (const cb of listeners.loadeddata ?? []) cb();
					}, 5);
				});
			},
		});
		queueMicrotask(() => {
			for (const cb of listeners.loadedmetadata ?? []) cb();
		});
		return video;
	};
	const makeCanvas = () => ({
		width: 0,
		height: 0,
		getContext: () => ({
			drawImage: () => {},
			getImageData: (x, y, w, h) => ({ data: lastFrame === "dark" ? rgba(w * h, () => [3, 3, 3]) : rgba(w * h, (p) => [p % 255, (p * 7) % 255, 120]) }),
		}),
		toBlob: (cb) => cb(new Blob([new Uint8Array([lastFrame === "dark" ? 0 : 9])], { type: "image/jpeg" })),
	});
	return { seeks, makeVideo, makeCanvas, createObjectURL: () => "blob:x", revokeObjectURL: () => {} };
}

test("posterSeekTimes: первая точка ~min(1с, 10%), дальше 25% и 50%", () => {
	assert.deepEqual(posterSeekTimes(0), [0]);
	assert.deepEqual(posterSeekTimes(NaN), [0]);
	const t = posterSeekTimes(109);
	assert.equal(t[0], 1);
	assert.equal(t.length, 3);
	assert.ok(t[1] > t[0] && t[2] > t[1]);
	assert.ok(Math.abs(posterSeekTimes(4)[0] - 0.4) < 1e-9);
});

test("isNearUniformDark: чёрный кадр — да, обычный и ровный светлый — нет", () => {
	assert.equal(isNearUniformDark(rgba(1000, () => [0, 0, 0])), true);
	assert.equal(isNearUniformDark(rgba(1000, () => [10, 12, 8])), true);
	assert.equal(isNearUniformDark(rgba(1000, () => [200, 200, 200])), false);
	assert.equal(isNearUniformDark(rgba(1000, (p) => (p % 2 ? [0, 0, 0] : [255, 255, 255]))), false);
	assert.equal(isNearUniformDark(null), false);
});

test("постер: тёмный первый кадр отбрасывается, берётся следующая точка", async () => {
	const a = adapters({ frameAt: (t) => (t <= 1 ? "dark" : "ok") });
	const r = await extractVideoPosterCapture({ type: "video/mp4" }, a);
	assert.ok(r);
	assert.deepEqual([...r.bytes], [9]);
	assert.equal(a.seeks.length, 2);
	assert.equal(r.duration, 109);
});

test("постер: все кадры тёмные — null (превью не заливается)", async () => {
	const a = adapters({ frameAt: () => "dark" });
	assert.equal(await extractVideoPosterCapture({ type: "video/mp4" }, a), null);
	assert.equal(a.seeks.length, 3);
});

test("постер: без requestVideoFrameCallback ждёт readyState>=2 (loadeddata), не рисует пустую поверхность", async () => {
	const a = adapters({ rvfc: false, readyStateAfterSeek: 1 });
	const r = await extractVideoPosterCapture({ type: "video/mp4" }, a);
	assert.ok(r);
	assert.equal(a.seeks.length, 1);
});

test("постер: кадр так и не декодирован — точка пропускается, итог null", async () => {
	const a = adapters({ rvfc: false, readyStateAfterSeek: 1, fireLoadedData: false });
	assert.equal(await extractVideoPosterCapture({ type: "video/mp4" }, { ...a, frameTimeoutMs: 20 }), null);
});

test("isDarkImageUrl: тёмная картинка — true, обычная — false, без DOM — false", async () => {
	const img = () => {
		const o = { naturalWidth: 480, naturalHeight: 853 };
		Object.defineProperty(o, "src", { set() { queueMicrotask(() => o.onload()); } });
		return o;
	};
	const canvas = (dark) => () => ({ getContext: () => ({ drawImage: () => {}, getImageData: (x, y, w, h) => ({ data: rgba(w * h, (p) => (dark ? [2, 2, 2] : [p % 255, 90, 30])) }) }) });
	assert.equal(await isDarkImageUrl("blob:a", { makeImage: img, makeCanvas: canvas(true) }), true);
	assert.equal(await isDarkImageUrl("blob:a", { makeImage: img, makeCanvas: canvas(false) }), false);
	assert.equal(await isDarkImageUrl("blob:a", { makeImage: null, makeCanvas: null }), false);
});
