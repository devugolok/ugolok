// NAY-147. Свой домен заранее и порог машины до установки.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { HELP_LOCALES } from "../scripts/help-pages.mjs";

const script = "install-ugolok.sh";

function bash(code) {
	return spawnSync("bash", ["-c", code], { encoding: "utf8" });
}

test("справка на каждом языке говорит про свой домен и замер до установки", () => {
	for (const locale of HELP_LOCALES) {
		const text = readFileSync(new URL(`../src/content/help/${locale}/svoj-server.md`, import.meta.url), "utf8");
		for (const needle of ["1859795", "512", "MemTotal", "05.12.2026", "ugolok.tech"]) {
			assert.ok(text.includes(needle), `${locale}: нет «${needle}»`);
		}
	}
	const ru = readFileSync(new URL("../src/content/help/ru/svoj-server.md", import.meta.url), "utf8");
	assert.match(ru, /Сценарий «только IP» не сделан/);
	assert.match(ru, /не норма продукта и не размер острова/);
	assert.match(ru, /Число ядер скрипт не проверяет/);
});

test("установщик останавливается до пакетов, если памяти или диска меньше замера", () => {
	const src = readFileSync(script, "utf8");
	const syntax = spawnSync("bash", ["-n", script], { encoding: "utf8" });
	assert.equal(syntax.status, 0, syntax.stderr);
	const main = src.slice(src.indexOf("ugolok_main()"));
	const hostCall = main.indexOf('problem="$(ugolok_host_problem)"');
	const pkgCall = main.indexOf("ugolok_install_packages");
	assert.ok(hostCall > 0 && hostCall < pkgCall);
	assert.match(src, /Сценарий «только IP» не сделан/);
	assert.match(src, /524288/);
	assert.match(src, /1859795/);

	const lowMem = bash(`
		UGOLK_INSTALL_LIB=1 source ${script}
		UGOLK_MEM_TOTAL_KB=524288 UGOLK_DISK_FREE_KB=99999999
		ugolok_host_problem
	`);
	assert.equal(lowMem.status, 0, lowMem.stderr);
	assert.match(lowMem.stdout, /остановил до пакетов/);
	assert.match(lowMem.stdout, /524288/);
	assert.match(lowMem.stdout, /не норма продукта/);

	const lowDisk = bash(`
		UGOLK_INSTALL_LIB=1 source ${script}
		UGOLK_MEM_TOTAL_KB=8000000 UGOLK_DISK_FREE_KB=1859794
		ugolok_host_problem
	`);
	assert.equal(lowDisk.status, 0, lowDisk.stderr);
	assert.match(lowDisk.stdout, /1859795/);
	assert.match(lowDisk.stdout, /05\.12\.2026/);

	const enough = bash(`
		UGOLK_INSTALL_LIB=1 source ${script}
		UGOLK_MEM_TOTAL_KB=8000000 UGOLK_DISK_FREE_KB=1859795
		ugolok_host_problem
		echo STATUS:empty
	`);
	assert.equal(enough.status, 0, enough.stderr);
	assert.equal(enough.stdout.trim(), "STATUS:empty");

	const blind = bash(`
		UGOLK_INSTALL_LIB=1 source ${script}
		unset UGOLK_MEM_TOTAL_KB
		ugolok_mem_total_kb() { return 1; }
		ugolok_host_problem
	`);
	assert.equal(blind.status, 0, blind.stderr);
	assert.match(blind.stdout, /Не прочитал память/);
});
