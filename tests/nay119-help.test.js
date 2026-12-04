// NAY-119 + NAY-123. Справка «Свой сервер» описывает сошедшуюся сборку.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { HELP_LOCALES } from "../scripts/help-pages.mjs";

const readTopic = (locale) => readFileSync(new URL(`../src/content/help/${locale}/svoj-server.md`, import.meta.url), "utf8");

test("NAY-119: на каждом языке есть честные якоря текущей установки", () => {
	for (const locale of HELP_LOCALES) {
		const text = readTopic(locale);
		for (const needle of ["install.sh", "8443", "404", "wss://", "ugolok.tech", "github.com/devugolok/ugolok", "journalctl -u ugolok-agent", "0.0.48", "DNS-only"]) {
			assert.ok(text.includes(needle), `${locale}: нет «${needle}»`);
		}
		assert.ok(text.length > 2000, `${locale}: текст слишком короткий`);
	}
});

test("NAY-123: русская справка описывает сошедшийся установщик", () => {
	const text = readTopic("ru");
	assert.match(text, /не вторая копия сайта/);
	assert.match(text, /--domain example\.com --ip 203\.0\.113\.10/);
	assert.match(text, /сообщения, файлы, звонки и уведомления идут через свой сервер/);
	assert.doesNotMatch(text, /звонки на твой сервер само не переключает/);
	assert.doesNotMatch(text, /адреса сам не подставляет/);
	assert.match(text, /Эта установка федерацию сама не включает/);
	assert.match(text, /Настройки → Сеть → «Свой сервер»/);
	assert.match(text, /официальный релиз 0\.0\.48 включает этот пакет/);
	assert.match(text, /серое облако/);
	assert.match(text, /просто резолвится/);
	assert.doesNotMatch(text, /Открой обычный Уголок/);
	assert.match(text, /agent\/install\.sh/);
	assert.match(text, /setup-push/);
});
