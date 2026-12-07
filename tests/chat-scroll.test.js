import { test } from "node:test";
import assert from "node:assert/strict";
import {
	NEAR_BOTTOM_PX,
	applyChatWindowUpdate,
	isNearBottom,
	mergeExpandedWindow,
	messageAnchor,
	nextScrollAction,
	scrollJumpBehavior,
	unseenBelow,
} from "../src/core/sync/chat-scroll-model.js";
import { buildPrefix, deriveRange, sliceCoversViewport, sliceRange } from "../src/ui/screens/chat/message-slice-model.js";

function m(lamportTs, msgId, extra = {}) {
	return { lamportTs, msgId, id: msgId, senderPubkey: extra.senderPubkey ?? "a", text: extra.text ?? msgId, ...extra };
}

test("isNearBottom: порог 96px, нулевая высота — «у низа»", () => {
	assert.equal(NEAR_BOTTOM_PX, 96);
	assert.equal(isNearBottom(1000, 804, 100), true);
	assert.equal(isNearBottom(1000, 803, 100), false);
	assert.equal(isNearBottom(0, 0, 0), true);
	assert.equal(isNearBottom(500, 0, 0), true);
});

test("nextScrollAction: своё сообщение важнее жеста, жест важнее «был у низа»", () => {
	assert.equal(nextScrollAction({ forceStick: true, userGesture: true, wasNearBottom: false }), "stick");
	assert.equal(nextScrollAction({ userGesture: true, wasNearBottom: true }), "hold");
	assert.equal(nextScrollAction({ wasNearBottom: true }), "stick");
	assert.equal(nextScrollAction({ wasNearBottom: false }), "hold");
});

test("unseenBelow считает только строго новее якоря", () => {
	const anchor = messageAnchor(m(2, "b"));
	assert.equal(unseenBelow([m(1, "a"), m(2, "b"), m(3, "c"), m(4, "d")], anchor), 2);
	assert.equal(unseenBelow([m(0, "z"), m(1, "a"), m(2, "b")], anchor), 0);
	assert.equal(unseenBelow([m(3, "c")], null), 0);
});

test("mergeExpandedWindow держит префикс и выкидывает исчезнувшее из хвоста", () => {
	const a = m(1, "a");
	const b = m(2, "b");
	const c = m(3, "c");
	const d = m(4, "d");
	assert.deepEqual(mergeExpandedWindow([a, b, c], [c, d]).map((x) => x.msgId), ["a", "b", "c", "d"]);
	assert.deepEqual(mergeExpandedWindow([a, b, c], [a, c]).map((x) => x.msgId), ["a", "c"]);
	assert.deepEqual(mergeExpandedWindow([a], []).map((x) => x.msgId), ["a"]);
	assert.deepEqual(mergeExpandedWindow([], [a, b]).map((x) => x.msgId), ["a", "b"]);
});

test("applyChatWindowUpdate: запоздавшие, правки и удаления", () => {
	const a = m(1, "a");
	const b = m(2, "b");
	const c = m(3, "c");
	const inside = applyChatWindowUpdate([a, c], { tail: [a, c], newcomers: [b] });
	assert.deepEqual(inside.map((x) => x.msgId), ["a", "b", "c"]);
	const skipped = applyChatWindowUpdate([b, c], { tail: [b, c], newcomers: [a], keepOlderNewcomers: false });
	assert.deepEqual(skipped.map((x) => x.msgId), ["b", "c"]);
	const kept = applyChatWindowUpdate([b, c], { tail: [b, c], newcomers: [a], keepOlderNewcomers: true });
	assert.deepEqual(kept.map((x) => x.msgId), ["a", "b", "c"]);
	const updated = applyChatWindowUpdate([a, b], { tail: [a, b], updates: [m(1, "a", { text: "правка" })] });
	assert.equal(updated[0].text, "правка");
	const dropped = applyChatWindowUpdate([a, b], { tail: [a, b], deletedIds: ["a"] });
	assert.deepEqual(dropped.map((x) => x.msgId), ["b"]);
});

test("scrollJumpBehavior: reduced-motion без плавной прокрутки", () => {
	assert.equal(scrollJumpBehavior(true), "auto");
	assert.equal(scrollJumpBehavior(false), "smooth");
});

test("срез не двигает окно, пока живые пузыри закрывают кадр с запасом", () => {
	assert.equal(sliceCoversViewport({ firstTop: -400, lastBottom: 1100, hostTop: 100, hostBottom: 800, atStart: false, atEnd: false, slackPx: 200 }), true);
	assert.equal(sliceCoversViewport({ firstTop: 40, lastBottom: 900, hostTop: 100, hostBottom: 800, atStart: false, atEnd: false, slackPx: 200 }), false);
	assert.equal(sliceCoversViewport({ firstTop: 80, lastBottom: 700, hostTop: 100, hostBottom: 800, atStart: true, atEnd: false, slackPx: 200 }), false);
	assert.equal(sliceCoversViewport({ firstTop: 80, lastBottom: 700, hostTop: 100, hostBottom: 800, atStart: true, atEnd: true, slackPx: 200 }), true);
});

test("срез: низ кадра — хвост, верх — начало, подгрузка держит якорь", () => {
	const messages = Array.from({ length: 3000 }, (_, i) => ({ msgId: `m${i}`, text: "ок" }));
	const prefix = buildPrefix(messages, new Map(), 4);
	assert.equal(prefix[0], 0);
	const step = prefix[2] - prefix[1];
	assert.equal(prefix[2999] - prefix[2998], step);
	assert.equal(prefix[3000] - prefix[2999], step - 4);
	const few = buildPrefix(messages.slice(0, 3), new Map(), 4);
	assert.deepEqual(sliceRange(few, 0, 800), { start: 0, end: 3 });
	const view = 800;
	const bottom = sliceRange(prefix, prefix[3000] - view, prefix[3000]);
	assert.equal(bottom.end, 3000);
	assert.ok(bottom.end - bottom.start < 80);
	assert.ok(prefix[bottom.end] - prefix[bottom.start] > view);
	const top = sliceRange(prefix, 0, view);
	assert.equal(top.start, 0);
	const anchor = messages[bottom.start].msgId;
	const more = Array.from({ length: 40 }, (_, i) => ({ msgId: `old${i}`, text: "старше" })).concat(messages);
	const kept = deriveRange(more, anchor, bottom.end - bottom.start);
	assert.equal(more[kept.start].msgId, anchor);
	assert.ok(kept.start >= 40);
});
