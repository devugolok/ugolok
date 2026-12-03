#!/usr/bin/env node
// Быстрый прогон тестов по staged-файлам для lefthook (NAY-48).
// Цель — уложиться примерно в 30 с: только связанные node:test и vitest --related.
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";

const TIMEOUT_MS = 28_000;
const files = process.argv.slice(2).filter(Boolean);
if (files.length === 0) process.exit(0);

const root = process.cwd();
const nodeTests = new Set();
const vitestInputs = [];

function addIfExists(p) {
	if (existsSync(p)) nodeTests.add(p);
}

function collectNamedNodeTests(stem) {
	if (!stem || stem === "index") return;
	const dirs = ["tests", "tests/harness"];
	for (const dir of dirs) {
		if (!existsSync(dir)) continue;
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".test.js") && !name.endsWith(".test.mjs")) continue;
			if (name === `${stem}.test.js` || name.startsWith(`${stem}-`) || name.includes(`-${stem}.`)) {
				addIfExists(join(dir, name));
			}
		}
	}
}

for (const raw of files) {
	const file = relative(root, raw).replace(/\\/g, "/");
	vitestInputs.push(file);
	if (/\.test\.(js|mjs)$/.test(file) && (file.startsWith("tests/") || file.includes("/tests/"))) {
		addIfExists(file);
		continue;
	}
	if (!file.startsWith("src/")) continue;
	const base = basename(file).replace(/\.(jsx?|mjs)$/, "");
	const parent = basename(dirname(file));
	collectNamedNodeTests(base);
	if (parent && parent !== "src" && parent !== ".") collectNamedNodeTests(parent);
}

// Два прогона делят стену времени, а не очередь. Правка в transport/ вместе с UI
// иначе съедала 28 с на node:test, и vitest убивался на старте, хотя каждый
// прогон по отдельности укладывается.
function runLimited(name, command, args) {
	return new Promise((resolve) => {
		const child = spawn(command, args, { stdio: "inherit", env: process.env });
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGTERM");
		}, TIMEOUT_MS);
		child.on("exit", (status) => {
			clearTimeout(timer);
			resolve({ name, status: status ?? 1, timedOut });
		});
		child.on("error", () => {
			clearTimeout(timer);
			resolve({ name, status: 1, timedOut: false });
		});
	});
}

const jobs = [];
if (nodeTests.size > 0) {
	const list = [...nodeTests];
	console.log(`[pre-commit-tests] node --test (${list.length}): ${list.join(" ")}`);
	jobs.push(runLimited("node:test", process.execPath, ["--test", ...list]));
}
if (vitestInputs.length > 0 && existsSync("vitest.config.js")) {
	console.log(`[pre-commit-tests] vitest related --run (${vitestInputs.length} файлов)`);
	jobs.push(runLimited("vitest", "npx", ["vitest", "related", "--run", "--passWithNoTests", ...vitestInputs]));
}
const results = await Promise.all(jobs);
for (const result of results) {
	if (result.timedOut) {
		console.error(`[pre-commit-tests] ${result.name} превысил лимит времени`);
		process.exit(1);
	}
	if (result.status) process.exit(result.status);
}
process.exit(0);
