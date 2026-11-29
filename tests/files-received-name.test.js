import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mountListLabel } from "../src/ui/mount-label.js";
import { screenSource } from "./helpers/screen-source.js";

const owner = "9ba6a553".padEnd(64, "0");

test("«Полученные»: имя папки главное, ник — второстепенно", () => {
	const nodes = new Map([["m1", { displayName: "Домашний ассистент" }]]);
	assert.deepEqual(mountListLabel({ mountId: "m1", ownerPubkey: owner }, nodes, { [owner]: { name: "naysy" } }), { title: "Домашний ассистент", sharer: "naysy" });
});

test("«Полученные»: без узла-ссылки/имени — как раньше, ник или начало ключа", () => {
	assert.deepEqual(mountListLabel({ mountId: "m2", ownerPubkey: owner }, new Map(), { [owner]: { name: "naysy" } }), { title: "naysy", sharer: null });
	assert.equal(mountListLabel({ mountId: "m2", ownerPubkey: owner }, new Map(), {}).title, `${owner.slice(0, 16)}…`);
});

test("диалог «Поделиться» называет папку; ключи во всех локалях", () => {
	const src = screenSource("files");
	assert.match(src, /folderName=\{projected\.value\.nodes\.get\(shareDialogTarget\)\?\.displayName\}/);
	assert.match(src, /t\("files\.shareDialogTitle", \{ name: folderName \}\)/);
	for (const loc of ["de", "en", "es", "fr", "it", "ja", "nl", "pl", "pt", "ru", "tr", "zh"]) {
		const f = JSON.parse(readFileSync(new URL(`../src/ui/i18n/locales/${loc}.json`, import.meta.url), "utf8")).files;
		assert.match(f.shareDialogTitle, /\{\{name\}\}/, loc);
		assert.match(f.receivedFrom, /\{\{name\}\}/, loc);
	}
});
