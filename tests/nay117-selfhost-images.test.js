// NAY-117. Селфхост тянет готовые образы, а не собирает strfry на VPS.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const pin = JSON.parse(readFileSync("agent/compose/selfhost-images.json", "utf8"));
const compose = readFileSync("agent/compose/docker-compose.yml", "utf8");
const install = readFileSync("agent/install.sh", "utf8");
const dockerfile = readFileSync("agent/compose/relay.Dockerfile", "utf8");
const publish = readFileSync("scripts/publish-selfhost-images.sh", "utf8");
const workflow = readFileSync(".github/workflows/selfhost-images.yml", "utf8");
const island = readFileSync("deploy/island/docker-compose.yml", "utf8");

function service(text, name) {
	const start = text.indexOf(`\n  ${name}:`);
	assert.ok(start >= 0, name);
	const next = text.slice(start + 1).search(/\n  [a-z][a-z0-9-]*:\s*\n/);
	return text.slice(start, next >= 0 ? start + 1 + next : undefined);
}

test("пин образов — точные теги GHCR и ревизия strfry", () => {
	assert.equal(pin.registry, "ghcr.io/devugolok");
	assert.equal(pin.relay.image, "ghcr.io/devugolok/ugolok-relay:1.0.1");
	assert.equal(pin.blossom.image, "ghcr.io/devugolok/ugolok-blossom:1.2.1");
	assert.equal(pin.blossom.privateImage, "git.ugolok.tech/naysy/ugolok-blossom:1.2.1");
	assert.match(pin.relay.strfryRev, /^[0-9a-f]{40}$/);
	assert.equal(pin.relay.strfryRepo, "https://github.com/hoytech/strfry.git");
	assert.equal(pin.relay.image.endsWith(":latest"), false);
	assert.equal(pin.blossom.image.endsWith(":latest"), false);
	assert.equal(pin.blossom.image.split(":").at(-1), pin.blossom.privateImage.split(":").at(-1));
});

test("compose селфхоста только pull, остров relay по-прежнему собирает сам", () => {
	const relay = service(compose, "relay");
	const blossom = service(compose, "blossom");
	assert.match(relay, new RegExp(`image:\\s+${pin.relay.image.replaceAll(".", "\\.")}\\s*$`, "m"));
	assert.match(blossom, new RegExp(`image:\\s+${pin.blossom.image.replaceAll(".", "\\.")}\\s*$`, "m"));
	assert.equal(/^\s+build:/m.test(relay), false);
	assert.equal(/^\s+build:/m.test(blossom), false);
	assert.equal(compose.includes("relay-src"), false);
	assert.match(compose, /image: coturn\/coturn:4\.6\.3/);
	assert.equal(relay.includes("latest"), false);
	assert.match(blossom, /image: ghcr\.io\/devugolok\/ugolok-blossom:1\.2\.1/);
	assert.match(island, /context:\s+\.\/relay-src/);
	assert.match(island, /git\.ugolok\.tech\/naysy\/ugolok-blossom:1\.2\.1/);
});

test("install.sh не клонирует strfry и скачивает готовые образы", () => {
	for (const file of ["agent/install.sh", "install-ugolok.sh"]) {
		const syntax = spawnSync("bash", ["-n", file], { encoding: "utf8" });
		assert.equal(syntax.status, 0, file + " " + syntax.stderr);
	}
	const body = readFileSync("install-ugolok.sh", "utf8");
	assert.equal(/git clone[^\n]*strfry/.test(body), false);
	assert.equal(body.includes("relay-src"), false);
	assert.equal(body.includes("hoytech/strfry"), false);
	assert.match(body, /docker compose .* pull relay blossom/);
	assert.match(body, /apt-get install -y -qq curl ca-certificates python3/);
	const pkgLine = body.split("\n").find((line) => line.includes("apt-get install -y -qq curl")) || "";
	assert.equal(/\bgit\b/.test(pkgLine), false);
	assert.equal(readFileSync("agent/install.sh", "utf8").includes("git clone"), false);
});

test("сборка образа фиксирует ревизию и не идёт на машину с 4 ГБ", () => {
	const syntax = spawnSync("bash", ["-n", "scripts/publish-selfhost-images.sh"], { encoding: "utf8" });
	assert.equal(syntax.status, 0, syntax.stderr);
	assert.match(dockerfile, /ARG STRFRY_REV=/);
	assert.match(dockerfile, /\bnodejs\b/);
	assert.match(dockerfile, /org\.opencontainers\.image\.revision="\$\{STRFRY_REV\}"/);
	assert.match(publish, /--platform linux\/amd64/);
	assert.match(publish, /--provenance=false/);
	assert.match(publish, /BUILDX_NO_DEFAULT_ATTESTATIONS=1/);
	assert.match(publish, /selfhost-images\.json/);
	assert.match(publish, /MemTotal/);
	assert.match(publish, /-lt 6000000/);
	assert.match(publish, /STRFRY_REV=\$rev/);
	assert.equal(publish.includes("latest"), true);
	assert.match(publish, /тег latest запрещён/);
	assert.match(workflow, /runs-on: ubuntu-latest/);
	assert.match(workflow, /github\.repository == 'devugolok\/ugolok'/);
	assert.equal(workflow.includes("publish-selfhost-images.sh relay"), true);
	assert.equal(workflow.includes("runs-on: ugolok"), false);
});

test("publish-selfhost-images отвергает неизвестный режим", () => {
	const run = spawnSync("bash", ["scripts/publish-selfhost-images.sh", "nope"], { encoding: "utf8" });
	assert.notEqual(run.status, 0);
	assert.match(run.stderr, /режим relay, blossom или all/);
});
