import { test } from "node:test";
import assert from "node:assert/strict";
import { LIKE_EMOJI_ID, LIKE_GLYPH, likeState, nextLikeReaction, withOwnReaction } from "../src/domain/content/comment-like.js";
import { reactionRowsToMap, emojiIdToChannelReaction } from "../src/domain/content/reactions.js";

const ME = "a".repeat(64);
const BOB = "b".repeat(64);
const EVE = "e".repeat(64);

test("сердечко — реакция канала ❤️ из общего набора", () => {
	assert.equal(LIKE_EMOJI_ID, "heart");
	assert.equal(emojiIdToChannelReaction(LIKE_EMOJI_ID), LIKE_GLYPH);
});

test("likeState: считает только ❤️ и видит моё", () => {
	const map = reactionRowsToMap([
		{ reactorPubkey: BOB, emoji: "❤️", createdAt: 1 },
		{ reactorPubkey: EVE, emoji: "👍", createdAt: 2 },
		{ reactorPubkey: ME, emoji: "❤️", createdAt: 3 },
	]);
	assert.deepEqual(likeState(map, ME), { count: 2, liked: true });
	assert.deepEqual(likeState(map, EVE), { count: 2, liked: false });
	assert.deepEqual(likeState(undefined, ME), { count: 0, liked: false });
});

test("nextLikeReaction: контур -> ❤️, залито -> снять; моя другая реакция заменяется сердечком", () => {
	assert.equal(nextLikeReaction({}, ME), LIKE_GLYPH);
	assert.equal(nextLikeReaction({ [ME]: { id: "heart", ts: 1 } }, ME), null);
	assert.equal(nextLikeReaction({ [ME]: { id: "thumbs-up", ts: 1 } }, ME), LIKE_GLYPH);
	assert.equal(nextLikeReaction({ [BOB]: { id: "heart", ts: 1 } }, ME), LIKE_GLYPH);
});

test("withOwnReaction: оптимистично ставит/снимает мою реакцию, не трогая исходную карту и чужие", () => {
	const before = new Map([["c1", { [BOB]: { id: "heart", ts: 1 } }]]);
	const liked = withOwnReaction(before, "c1", ME, "heart", 5);
	assert.notEqual(liked, before);
	assert.deepEqual(before.get("c1"), { [BOB]: { id: "heart", ts: 1 } });
	assert.deepEqual(likeState(liked.get("c1"), ME), { count: 2, liked: true });
	const unliked = withOwnReaction(liked, "c1", ME, null);
	assert.deepEqual(likeState(unliked.get("c1"), ME), { count: 1, liked: false });
	const fresh = withOwnReaction(undefined, "c2", ME, "heart", 7);
	assert.deepEqual(fresh.get("c2"), { [ME]: { id: "heart", ts: 7 } });
});
