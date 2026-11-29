// Картинка внутри текста = ссылка att:<digest> на своё вложение поста.
import { test } from "node:test";
import assert from "node:assert/strict";
import { attachmentRef, pendingAttachmentRef, parseAttachmentRef, referencedAttachmentDigests, resolvePendingAttachmentRefs, splitInlineAttachments } from "../src/core/markdown/attachment-ref.js";

const D1 = "a".repeat(64);
const D2 = "b".repeat(64);
const ID = "123e4567-e89b-42d3-a456-426614174000";
const ID2 = "123e4567-e89b-42d3-a456-426614174999";

test("parseAttachmentRef: только att:<64 hex>", () => {
	assert.equal(parseAttachmentRef(attachmentRef(D1)), D1);
	for (const bad of ["att:" + D1.slice(1), "att:" + "A".repeat(64), "https://x/" + D1, "att:pending-" + ID, null, ""]) assert.equal(parseAttachmentRef(bad), null);
});

test("referencedAttachmentDigests находит картинки att: в любой глубине, игнорирует внешние", () => {
	const src = `Текст ![фото](att:${D1}) и\n\n> цитата ![x](att:${D2})\n\n![внешняя](https://example.com/a.png) [ссылка](att:${"c".repeat(64)})`;
	assert.deepEqual([...referencedAttachmentDigests(src)].sort(), [D1, D2]);
	assert.equal(referencedAttachmentDigests("просто текст").size, 0);
});

test("resolvePendingAttachmentRefs: загруженные -> digest, не загруженные -> подпись", () => {
	const src = `А ![кот \\] рыжий](${pendingAttachmentRef(ID)}) Б ![пёс](${pendingAttachmentRef(ID2)})`;
	const out = resolvePendingAttachmentRefs(src, new Map([[ID, D1]]));
	assert.equal(out, `А ![кот \\] рыжий](att:${D1}) Б пёс`);
	assert.equal(resolvePendingAttachmentRefs("без картинок", new Map()), "без картинок");
});

test("splitInlineAttachments делит вложения на показанные в тексте и остальные", () => {
	const a1 = { manifestDigest: D1, name: "1" };
	const a2 = { manifestDigest: D2, name: "2" };
	assert.deepEqual(splitInlineAttachments(`![](att:${D2})`, [a1, a2]), { inline: [a2], rest: [a1] });
	const none = splitInlineAttachments("текст", [a1]);
	assert.deepEqual(none, { inline: [], rest: [a1] });
	assert.deepEqual(splitInlineAttachments("", null), { inline: [], rest: [] });
});
