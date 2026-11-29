// Проверки прохода безопасности. Каждая — конкретный сценарий против
// текущих функций, без сети и без боевого сервера.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { generateSecretKey } from "nostr-tools/pure";
import { safeExternalUrl, safeHref } from "../src/core/markdown/sanitize.js";
import { sign, verify } from "../src/core/crypto/sign.js";
import { validateEventId } from "../src/domain/events/validators.js";
import { isTrustedImageUrl, registerTrustedImageOrigins } from "../src/domain/media/url-guard.js";
import { joinPerm } from "../src/domain/files/permissions.js";
import { filesContentSrc, filesContentToken } from "../src/domain/files/player-bridge.js";
import { safeServedMime } from "../src/domain/files/sw-timeout.js";
import { buildInviteUrl } from "../src/domain/rooms/room-invite.js";
import { getRuntimeConfig, loadRuntimeConfig, resetRuntimeConfig } from "../src/domain/settings/runtime-config.js";
import { parseRelayUrl } from "../src/domain/settings/bootstrap-endpoints.js";
import { isClean } from "../src/domain/discovery/wordfilter.js";
import { schema } from "../src/ui/editor/schema.js";
import { createLimiter } from "../server/strfry/rate-limit.mjs";
import { decide } from "../server/strfry/write-policy.mjs";

const HEX64 = "ab".repeat(32);

function relayEvent(pubkey, kind, content = "") {
	return {
		id: "11".repeat(32),
		pubkey,
		created_at: 1_700_000_000,
		kind,
		tags: [],
		content,
		sig: "22".repeat(64),
	};
}

test("1. javascript: в ссылке сообщения не остаётся ссылкой", () => {
	assert.equal(safeHref("javascript:alert(1)"), null);
	assert.equal(safeHref("JavaScript:alert(1)"), null);
});

test("2. data:text/html не проходит как адрес", () => {
	assert.equal(safeHref("data:text/html,<script>alert(1)</script>"), null);
});

test("3. схема, спрятанная управляющими символами, всё равно отбрасывается", () => {
	assert.equal(safeHref("java\nscript:alert(1)"), null);
	assert.equal(safeHref("\u0000javascript:alert(1)"), null);
});

test("4. обычные https и mailto остаются", () => {
	assert.equal(safeHref("https://ugolok.tech/help"), "https://ugolok.tech/help");
	assert.equal(safeHref("mailto:support@ugolok.tech"), "mailto:support@ugolok.tech");
});

test("4a. протокол-относительные и «\\»-варианты (уводили окно WebView на чужой сайт) — не ссылки", () => {
	for (const href of ["//evil.example/x", "///evil.example", "/\\evil.example", "\\\\evil.example", "\\/evil.example", " //evil.example", "\t//evil.example"]) {
		assert.equal(safeHref(href), null, JSON.stringify(href));
	}
});

test("4b. в пользовательском тексте — только абсолютные http(s) с хостом и mailto", () => {
	for (const href of ["/settings", "#/settings", "./a", "../a", "page.html", "https:evil.example", "https:/evil.example", "https:\\\\evil.example", "https://", "http:///x", "mailto:", "ftp://x.example", "tel:+1"]) {
		assert.equal(safeHref(href), null, JSON.stringify(href));
	}
	for (const href of ["https://example.com", "http://example.com/a?b=c#d", "HTTPS://Example.com", "mailto:a@b.example"]) {
		assert.equal(safeHref(href), href, href);
	}
});

test("4c. разметка: [x](//evil) и [x](/\\evil) показываются текстом, без ссылки", async () => {
	const { parseRich } = await import("../src/core/markdown/parse.js");
	const urls = [];
	const walk = (n) => {
		if (n.type === "link") urls.push(n.url);
		(n.children ?? []).forEach(walk);
	};
	walk(parseRich("[a](//evil.example) [b](/\\evil.example) [c](https://ok.example)"));
	assert.deepEqual(urls.map((u) => safeHref(u)), [null, null, "https://ok.example"]);
});

test("5. наружу открываются только http(s) и mailto", () => {
	assert.equal(safeExternalUrl("javascript:alert(1)"), null);
	assert.equal(safeExternalUrl("file:///etc/passwd"), null);
	assert.equal(safeExternalUrl("//evil.example/phish"), null);
	assert.equal(safeExternalUrl("https://example.com/a"), "https://example.com/a");
});

test("6. картинка профиля: svg в data-URL и чужой хост не показываются", () => {
	registerTrustedImageOrigins(["https://blossom.ugolok.tech"]);
	assert.equal(isTrustedImageUrl("data:image/svg+xml;base64,PHN2Zy8+"), false);
	assert.equal(isTrustedImageUrl("javascript:alert(1)"), false);
	assert.equal(isTrustedImageUrl("https://evil.example/pixel.png"), false);
});

test("7. картинка со своего Blossom и растровый data-URL разрешены", () => {
	registerTrustedImageOrigins(["https://blossom.ugolok.tech"]);
	assert.equal(isTrustedImageUrl("https://blossom.ugolok.tech/aabb"), true);
	assert.equal(isTrustedImageUrl("data:image/png;base64,aaaa"), true);
	assert.equal(isTrustedImageUrl("blob:https://ugolok.tech/uuid"), true);
});

test("8. подмена содержимого события ломает id", () => {
	const sk = generateSecretKey();
	const event = sign({ kind: 1, created_at: 1_700_000_000, tags: [], content: "привет" }, sk);
	assert.equal(validateEventId(event), true);
	assert.equal(validateEventId({ ...event, content: "чужое" }), false);
});

test("9. подпись не сходится, если содержимое подменили", () => {
	const sk = generateSecretKey();
	const event = sign({ kind: 1, created_at: 1_700_000_000, tags: [], content: "привет" }, sk);
	assert.equal(verify(event), true);
	assert.equal(verify({ ...event, content: "чужое" }), false);
});

test("10. переполнение таблицы лимитов не обнуляет уже открытые окна", () => {
	const limiter = createLimiter({ maxTrackedKeys: 4 });
	const policy = { limits: { perPubkeyPerMinute: 1, perIpPerMinute: 1000, newPubkeysPerIpPerHour: 100 } };
	const open = { whitelist: new Set(["*"]), peers: null, stopwords: [], policy, limiter };
	const send = (pubkey, now) => decide(
		{ type: "new", event: relayEvent(pubkey, 1), sourceType: "IP4", sourceInfo: "203.0.113.8" },
		{ ...open, now },
	);
	const a = "aa".repeat(32);
	const b = "bb".repeat(32);
	const c = "cc".repeat(32);
	assert.equal(send(a, 0).action, "accept");
	assert.equal(send(b, 1).action, "accept");
	const flooded = send(c, 2);
	assert.equal(flooded.action, "reject");
	assert.match(flooded.msg, /busy/);
	const again = send(a, 3);
	assert.equal(again.action, "reject");
	assert.match(again.msg, /this key/);
});

test("11. личное событие не принимается из зеркала, даже если kind записан у пира", () => {
	const res = decide(
		{ type: "new", event: relayEvent(HEX64, 4, "secret"), sourceType: "Sync", sourceInfo: "wss://peer.example" },
		{ whitelist: new Set(["*"]), peers: { kinds: [4, 1], peers: [{ url: "wss://peer.example" }] }, stopwords: [] },
	);
	assert.equal(res.action, "reject");
	assert.match(res.msg, /mirror/);
});

test("12. ключ не из белого списка не пишет обычное событие", () => {
	const res = decide(
		{ type: "new", event: relayEvent("cd".repeat(32), 1), sourceType: "IP4", sourceInfo: "203.0.113.9" },
		{ whitelist: new Set([HEX64]), peers: null, stopwords: [] },
	);
	assert.equal(res.action, "reject");
	assert.match(res.msg, /whitelist/);
});

test("13. режим read-only закрывает запись клиента", () => {
	const res = decide(
		{ type: "new", event: relayEvent(HEX64, 1), sourceType: "IP4", sourceInfo: "203.0.113.9" },
		{ whitelist: new Set(["*"]), peers: null, stopwords: [], policy: { mode: "readonly" } },
	);
	assert.equal(res.action, "reject");
	assert.match(res.msg, /read-only/);
});

test("14. пароль комнаты не попадает в путь и query ссылки", () => {
	const password = "secret-room-password";
	const url = buildInviteUrl("https://ugolok.tech/", { name: "кухня", password, suffix: "abc" });
	const head = url.split("#")[0];
	assert.equal(new URL(url).search, "");
	assert.ok(!head.includes(password));
	assert.ok(url.includes("#"));
});

test("15. config.json не превращает javascript: и file: в адрес TURN или push", async () => {
	resetRuntimeConfig();
	await loadRuntimeConfig({
		fetchImpl: async () => ({
			ok: true,
			json: async () => ({
				turnCredentialsUrl: "javascript:alert(1)",
				pushBridge: "file:///etc/passwd",
				relays: ["javascript:alert(1)", "wss://relay.example/"],
			}),
		}),
	});
	const cfg = getRuntimeConfig();
	assert.equal(cfg.turnCredentialsUrl, undefined);
	assert.equal(cfg.pushBridge, undefined);
	assert.deepEqual(cfg.relays, ["wss://relay.example"]);
	assert.equal(parseRelayUrl("javascript:alert(1)"), null);
	await loadRuntimeConfig({
		fetchImpl: async () => ({
			ok: true,
			json: async () => ({
				turnCredentialsUrl: "/api/turn-credentials",
				pushBridge: "//evil.example/push",
			}),
		}),
	});
	const sameOrigin = getRuntimeConfig();
	assert.equal(sameOrigin.turnCredentialsUrl, "/api/turn-credentials");
	assert.equal(sameOrigin.pushBridge, undefined);
	resetRuntimeConfig();
});

test("16. вставка javascript-ссылки в редактор не создаёт метку ссылки", () => {
	const getAttrs = schema.marks.link.spec.parseDOM[0].getAttrs;
	assert.equal(getAttrs({ getAttribute: () => "javascript:alert(1)" }), false);
	assert.deepEqual(getAttrs({ getAttribute: () => "https://ugolok.tech/help" }), { href: "https://ugolok.tech/help" });
});

test("17. неизвестный уровень прав не становится own и не даёт NaN", () => {
	assert.equal(joinPerm("own", "nope"), "own");
	assert.equal(joinPerm("nope", "nope"), "none");
	assert.equal(joinPerm("read", undefined), "read");
});

test("18. service worker не отдаёт html и svg как исполняемый тип", () => {
	assert.equal(safeServedMime("text/html"), "application/octet-stream");
	assert.equal(safeServedMime("image/svg+xml"), "application/octet-stream");
	assert.equal(safeServedMime("application/javascript"), "application/octet-stream");
	assert.equal(safeServedMime("video/mp4"), "video/mp4");
	assert.equal(safeServedMime("audio/webm"), "audio/webm");
	const sw = readFileSync(new URL("../service-worker.js", import.meta.url), "utf8");
	assert.match(sw, /function safeServedMime\(mime\)/);
	assert.match(sw, /files-content:arm/);
	assert.match(sw, /armedContentTokens/);
});

test("19. адрес моста файлов несёт секрет вкладки и не кладёт его в путь дважды по-разному", () => {
	const src = filesContentSrc("ab".repeat(32));
	assert.match(src, /^\/files-content\/[0-9a-f]{64}\?t=[0-9a-f]{32}$/);
	assert.ok(src.endsWith(filesContentToken()));
	assert.equal(filesContentSrc("cd".repeat(32)).split("t=")[1], filesContentToken());
});

test("20. фильтр слов карточки «Кто здесь» склеивает разрядку, но это не граница безопасности", () => {
	const words = ["пидор"];
	assert.equal(isClean("п и д о р", words), false);
	assert.equal(isClean("пидор", words), false);
	assert.equal(isClean("обычный текст", words), true);
});

test("21. слишком длинный адрес картинки отбрасывается", () => {
	assert.equal(isTrustedImageUrl(`https://blossom.ugolok.tech/${"a".repeat(5000)}`), false);
});

test("22. фильтр слов ловит точки и латинскую подмену, не-JSON карточки тоже", () => {
	const words = ["пидор"];
	assert.equal(isClean("п.и.д.о.р", words), false);
	assert.equal(isClean("пид\u006fр", words), false);
	const bad = decide(
		{ type: "new", event: relayEvent(HEX64, 30073, "пидop"), sourceType: "IP4", sourceInfo: "203.0.113.10" },
		{ whitelist: new Set(["*"]), peers: null, stopwords: words },
	);
	assert.equal(bad.action, "reject");
	const note = decide(
		{ type: "new", event: relayEvent(HEX64, 30073, JSON.stringify({ note: "пидор" })), sourceType: "IP4", sourceInfo: "203.0.113.10" },
		{ whitelist: new Set(["*"]), peers: null, stopwords: words },
	);
	assert.equal(note.action, "reject");
});

test("23. журнал без формы пачки не проходит открытый kind", () => {
	const res = decide(
		{ type: "new", event: relayEvent(HEX64, 30076, "не пачка"), sourceType: "IP4", sourceInfo: "203.0.113.11" },
		{ whitelist: new Set([]), peers: null, stopwords: [] },
	);
	assert.equal(res.action, "reject");
	assert.match(res.msg, /journal/);
});
