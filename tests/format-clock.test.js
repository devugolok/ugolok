import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { formatInLocalZone } from "../src/ui/format-clock.js";

const evening = new Date(2026, 10, 10, 22, 30, 0).getTime();

test("formatInLocalZone: 22:30 локально остаётся 22:30, не час UTC", () => {
	const shown = formatInLocalZone(evening, "ru", { hour: "2-digit", minute: "2-digit" });
	assert.equal(shown, "22:30");
	const utcHour = String(new Date(evening).getUTCHours()).padStart(2, "0");
	if (utcHour !== "22") assert.notEqual(shown.slice(0, 2), utcHour);
});

test("formatInLocalZone: английский 12-часовой формат от локального часа", () => {
	const shown = formatInLocalZone(evening, "en", { hour: "2-digit", minute: "2-digit" });
	assert.match(shown, /10:30/);
	assert.match(shown, /PM/);
	assert.equal(formatInLocalZone(new Date(2026, 10, 10, 9, 5).getTime(), "en", { hour: "2-digit", minute: "2-digit" }).replace(/\s/g, " "), "09:05 AM");
});

test("formatInLocalZone: дата — локальный день, не сутки UTC", () => {
	// 11 ноября 01:00 по местному. В поясе восточнее UTC это ещё 10 ноября по UTC.
	const ms = new Date(2026, 10, 11, 1, 0, 0).getTime();
	const shown = formatInLocalZone(ms, "ru", { dateStyle: "short", timeStyle: "short" });
	assert.match(shown, /11\.11\.2026/);
	assert.match(shown, /01:00/);
	if (new Date(ms).getUTCDate() !== 11) assert.doesNotMatch(shown, /10\.11\.2026/);
});

test("formatInLocalZone: на здоровой зоне строка совпадает с прежним toLocale*", () => {
	const ms = evening;
	const timeOpts = { hour: "2-digit", minute: "2-digit" };
	assert.equal(formatInLocalZone(ms, "ru", timeOpts), new Date(ms).toLocaleTimeString("ru", timeOpts));
	const dateOpts = { dateStyle: "short", timeStyle: "short" };
	assert.equal(formatInLocalZone(ms, "ru", dateOpts), new Date(ms).toLocaleString("ru", dateOpts));
	assert.equal(formatInLocalZone(ms, "de", dateOpts), new Date(ms).toLocaleString("de", dateOpts));
});

test("formatInLocalZone: пусто для нечисла", () => {
	assert.equal(formatInLocalZone(undefined, "ru", { hour: "2-digit" }), "");
	assert.equal(formatInLocalZone(Number.NaN, "ru", { hour: "2-digit" }), "");
});

test("чаты, каналы и комментарии берут время из formatInLocalZone", () => {
	const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
	const bubble = read("../src/ui/components/message-bubble.jsx");
	assert.match(bubble, /formatInLocalZone\(sentAt \* 1000/);
	assert.doesNotMatch(bubble, /toLocaleTimeString/);
	const post = read("../src/ui/components/post-card.jsx");
	assert.match(post, /formatInLocalZone\(unixSeconds \* 1000/);
	assert.match(read("../src/ui/components/comment-node.jsx"), /formatDateTime\(comment\.createdAt\)/);
	assert.match(read("../src/ui/components/channel-message.jsx"), /sentAt: message\.createdAt/);
	const list = read("../src/ui/screens/chat/chat-list.jsx");
	assert.match(list, /formatInLocalZone\(ms, locale/);
	assert.doesNotMatch(list, /toLocaleTimeString/);
	assert.match(read("../src/ui/screens/search-live.js"), /formatInLocalZone\(unixSeconds \* 1000/);
	assert.match(read("../src/ui/components/attachment-view.jsx"), /formatInLocalZone\(at \* 1000/);
	assert.match(read("../src/ui/screens/journal.jsx"), /formatInLocalZone\(ms, currentLocale\.value/);
	assert.doesNotMatch(read("../src/ui/screens/journal.jsx"), /toLocaleTimeString/);
	assert.match(read("../src/ui/screens/channels.jsx"), /formatInLocalZone\(unixSeconds \* 1000/);
});
