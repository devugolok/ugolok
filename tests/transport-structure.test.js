// Каркас разбиения transport.js (transport-decomposition.md, шаг 0):
// 1) фасад отдаёт ровно тот же список имён — 30+ файлов-потребителей не трогаются;
// 2) правила импорта внутри src/ui/signals/transport/ (кто кого может импортировать).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative, resolve, sep } from "node:path";
import { transportFiles, TRANSPORT_DIR, TRANSPORT_FACADE } from "./helpers/transport-source.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const EXPECTED_EXPORTS = [
	"connState",
	"ensureConnected",
	"fetchDeviceKeyPackages",
	"fetchDiscoveryProfiles",
	"fetchInboxRelays",
	"fetchJournalEvents",
	"fetchOwnKeyPackageAnnounces",
	"fetchProfiles",
	"getRelayMembers",
	"getTransportMachines",
	"isDiscoveryExpiryTimerActive",
	"nextLamportTick",
	"primeNewChannelTopics",
	"publish",
	"publishToContact",
	"receiveLamportTick",
	"reconnectWithNewSettings",
	"refreshChannelContentSubscription",
	"refreshChannelGrantSubscription",
	"refreshFileShareGrantSubscription",
	"refreshFileSubtreeOpSubscription",
	"refreshGroupMessageSubscription",
	"refreshLiveContactListSubscription",
	"refreshLiveDiscoverySubscription",
	"refreshLiveMirrorSubscription",
	"refreshLiveProfileSubscription",
	"refreshOutgoingPeerListSubscription",
	"resumeTransport",
	"syncMirroredHistory",
	"synced",
	"transportStatus",
];

test("фасад transport.js: список экспортов не изменился (31 имя)", () => {
	// Настоящий import в отдельном процессе — с тем же загрузчиком и fake-indexeddb, что у стендов.
	const loader = new URL("./harness/node-loader.mjs", import.meta.url).href;
	const script = `import "fake-indexeddb/auto"; const m = await import(${JSON.stringify(new URL("../src/ui/signals/transport.js", import.meta.url).href)}); console.log(JSON.stringify(Object.keys(m).sort()));`;
	const out = execFileSync(process.execPath, ["--experimental-loader", loader, "--no-warnings", "--input-type=module", "-e", script], {
		cwd: root,
		encoding: "utf8",
		timeout: 60000,
	});
	const names = JSON.parse(out.trim().split("\n").pop());
	assert.deepEqual(names, [...EXPECTED_EXPORTS].sort());
});

function importsOf(file) {
	const src = readFileSync(file, "utf8");
	const out = [];
	for (const m of src.matchAll(/(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+["']([^"']+)["']/g)) out.push(m[1]);
	for (const m of src.matchAll(/(?:^|\n)\s*import\s+["']([^"']+)["']/g)) out.push(m[1]);
	for (const m of src.matchAll(/import\(\s*["']([^"']+)["']\s*\)/g)) out.push(m[1]);
	return out.filter((s) => s.startsWith(".")).map((s) => resolve(dirname(file), s.split("?")[0]));
}

const inDir = (p, dir) => p === dir || p.startsWith(dir + sep);
const ROUTES = join(TRANSPORT_DIR, "routes");
const UPPER = new Set([join(TRANSPORT_DIR, "session.js"), join(TRANSPORT_DIR, "login-sequence.js")]);

function walkSrc(dir) {
	const out = [];
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) out.push(...walkSrc(p));
		else if (/\.(js|jsx|mjs)$/.test(name)) out.push(p);
	}
	return out;
}

test("правила импорта транспорта: части не тянут фасад, отделы — друг друга, нижние слои — верхние", () => {
	const problems = [];
	for (const file of transportFiles()) {
		if (file === TRANSPORT_FACADE) continue;
		const rel = relative(root, file);
		for (const dep of importsOf(file)) {
			if (dep === TRANSPORT_FACADE) problems.push(`${rel}: импортирует фасад transport.js (цикл)`);
			if (inDir(file, ROUTES) && inDir(dep, ROUTES) && dep !== file) problems.push(`${rel}: отдел импортирует другой отдел ${relative(root, dep)}`);
			if (inDir(file, ROUTES) && UPPER.has(dep)) problems.push(`${rel}: отдел импортирует ${relative(root, dep)} (слой выше)`);
			if (!inDir(file, ROUTES) && !UPPER.has(file) && (inDir(dep, ROUTES) || UPPER.has(dep))) problems.push(`${rel}: нижний слой импортирует ${relative(root, dep)}`);
		}
	}
	assert.deepEqual(problems, []);
});

test("правила импорта транспорта: снаружи — только через фасад transport.js", () => {
	const problems = [];
	for (const file of walkSrc(join(root, "src"))) {
		if (file === TRANSPORT_FACADE || inDir(file, TRANSPORT_DIR)) continue;
		for (const dep of importsOf(file)) {
			if (inDir(dep, TRANSPORT_DIR)) problems.push(`${relative(root, file)} → ${relative(root, dep)}`);
		}
	}
	assert.deepEqual(problems, []);
});
