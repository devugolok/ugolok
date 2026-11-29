import test from "node:test";
import assert from "node:assert/strict";
import { parseId3, id3TagSize } from "../src/domain/media/id3.js";

const enc = (s) => [...new TextEncoder().encode(s)];
const be32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const syncsafe = (n) => [(n >> 21) & 127, (n >> 14) & 127, (n >> 7) & 127, n & 127];
const utf16 = (s) => {
	const out = [0xff, 0xfe];
	for (const c of s) out.push(c.charCodeAt(0) & 255, c.charCodeAt(0) >> 8);
	return out;
};

function tag(major, frames) {
	const body = [];
	for (const [id, data] of frames) {
		if (major === 2) body.push(...enc(id), (data.length >> 16) & 255, (data.length >> 8) & 255, data.length & 255, ...data);
		else body.push(...enc(id), ...(major === 4 ? syncsafe(data.length) : be32(data.length)), 0, 0, ...data);
	}
	body.push(0, 0, 0, 0); // паддинг
	return new Uint8Array([...enc("ID3"), major, 0, 0, ...syncsafe(body.length), ...body]);
}

const JPEG = [0xff, 0xd8, 0xff, 0xe0, 1, 2, 3];

test("id3: v2.3, UTF-16 название, латиница исполнитель, передняя обложка предпочтительнее", () => {
	const t = tag(3, [
		["TIT2", [1, ...utf16("Песня"), 0, 0]],
		["TPE1", [0, ...enc("Artist")]],
		["APIC", [0, ...enc("image/png"), 0, 0, ...enc("back"), 0, 9, 9]],
		["APIC", [0, ...enc("image/jpeg"), 0, 3, ...enc("front"), 0, ...JPEG]],
	]);
	const r = parseId3(t);
	assert.equal(r.title, "Песня");
	assert.equal(r.artist, "Artist");
	assert.equal(r.cover.mime, "image/jpeg");
	assert.deepEqual([...r.cover.bytes], JPEG);
	assert.equal(id3TagSize(t), t.length);
});

test("id3: v2.4 UTF-8 и v2.2 PIC", () => {
	const r4 = parseId3(tag(4, [["TIT2", [3, ...enc("Тест")]], ["TALB", [3, ...enc("Альбом")]]]));
	assert.equal(r4.title, "Тест");
	assert.equal(r4.album, "Альбом");
	assert.equal(r4.cover, null);
	const r2 = parseId3(tag(2, [["TT2", [0, ...enc("Old")]], ["PIC", [0, ...enc("JPG"), 3, 0, ...JPEG]]]));
	assert.equal(r2.title, "Old");
	assert.deepEqual([...r2.cover.bytes], JPEG);
});

test("id3: без тега и с обрезанным кадром — не падает", () => {
	assert.equal(parseId3(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])), null);
	assert.equal(id3TagSize(new Uint8Array(4)), 0);
	const t = tag(3, [["TIT2", [0, ...enc("Ok")]]]);
	const cut = t.slice(0, t.length - 8);
	assert.doesNotThrow(() => parseId3(cut));
});
