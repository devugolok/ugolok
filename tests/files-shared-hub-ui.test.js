// Раздел «Общие» (вариант Б): проводка UI по исходникам — тот же приём, что files-node-times.test.js
// (компоненты Preact здесь без DOM-окружения). Логика — в files-shared-hub-model.test.js и files-shares-signals.test.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { screenSource } from "./helpers/screen-source.js";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const LOCALES = ["de", "en", "es", "fr", "it", "ja", "nl", "pl", "pt", "ru", "tr", "zh"];

test("шапка «Файлов»: кнопка «Общие» (люди + бейдж новых) вместо «Полученные»; вкладки «Мне»/«Я делюсь»", () => {
	const files = screenSource("files");
	assert.match(files, /aria-label=\{unseenShared > 0 \? `\$\{t\("files\.sharedHubButton"\)\}/);
	assert.match(files, /<IconPeople aria-hidden="true" \/>\s*\{unseenShared > 0 \? <span class="badge screen-tools__badge">\{unseenShared\}<\/span>/);
	assert.doesNotMatch(files, /receivedFoldersTab/);
	assert.match(files, /tabs=\{view === "shared" && openMountId === null \? <SharedTabs/);
	const hub = read("../src/ui/components/shared-hub.jsx");
	assert.match(hub, /t\("files\.sharedTabToMe"\)/);
	assert.match(hub, /t\("files\.sharedTabIShare"\)/);
	assert.match(hub, /role="tablist"/);
});

test("«Мои файлы»: папка-ссылка на долю открывает долю; у своей общей — подпись «👥 ники» → лист «Доступ»", () => {
	const files = screenSource("files");
	assert.match(files, /if \(entry\.kind === "dir" && mountForNode\(activeMounts\.value, entry\.id\)\) \{\s*await openMountView\(entry\.id\);/);
	assert.match(files, /<ShareCaption entry=\{entry\} onOpenAccess=\{openAccessPanel\} \/>/);
	assert.match(files, /<SharedFolderIcon received=/);
});

test("лист «Доступ»: убрать у каждого, добавить людей, отправить изменения, закрыть всем; подсказка про скачанное", () => {
	const sheet = read("../src/ui/components/access-sheet.jsx");
	for (const key of ["accessNote", "accessRevokeAria", "accessAddPeople", "accessSendChanges", "accessCloseAll", "sharedSince"]) assert.match(sheet, new RegExp(`files\\.${key}`), key);
	const files = screenSource("files");
	assert.match(files, /closeAccessForAll\(ownerPubkey, privKeySig\.value, dbKeySig\.value, nodeId, publish\)/);
	assert.match(files, /window\.confirm\(t\("files\.accessCloseAllConfirm"/);
	assert.match(files, /existing=\{new Set\(\(shareGrantees\.value\.get\(shareDialogTarget\)/);
	const css = read("../src/styles/components/shared.css");
	assert.match(css, /@media \(min-width: 64em\)[\s\S]*\.sheet \{[\s\S]*inline-size: 26rem/);
	assert.match(read("../src/styles/index.css"), /components\/shared\.css" layer\(components\)/);
});

test("строки «Общих» есть во всех 12 локалях, плейсхолдеры на месте, в не-en локалях не копия английского", () => {
	const en = JSON.parse(read("../src/ui/i18n/locales/en.json")).files;
	const keys = ["sharedHubButton", "sharedTabToMe", "sharedTabIShare", "sharedTabsAria", "iShareEmpty", "sharedSince", "accessSheetTitle", "accessNote", "accessRevokeAria", "accessRevokeConfirm", "accessAddPeople", "accessSendChanges", "accessCloseAll", "accessCloseAllConfirm", "unmountButton"];
	for (const loc of LOCALES) {
		const f = JSON.parse(read(`../src/ui/i18n/locales/${loc}.json`)).files;
		for (const k of keys) {
			assert.ok(typeof f[k] === "string" && f[k].length > 0, `${loc}.${k}`);
			for (const ph of (en[k].match(/\{\{\w+\}\}/g) ?? [])) assert.ok(f[k].includes(ph), `${loc}.${k} ${ph}`);
			if (loc !== "en") assert.notEqual(f[k], en[k], `${loc}.${k} — копия английского`);
		}
		assert.deepEqual(Object.keys(f.sharedNewCount).sort(), ["few", "many", "one", "other"], loc);
		for (const v of Object.values(f.sharedNewCount)) assert.ok(v.includes("{{count}}"), loc);
	}
});
