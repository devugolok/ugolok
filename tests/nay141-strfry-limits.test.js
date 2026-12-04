// NAY-141. Шаблон установщика должен держать те же лимиты события и кадра,
// что официальный релей и остров. Кадр меньше события режет EVENT раньше,
// чем strfry смотрит maxEventSize.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

function limit(path, key) {
	const text = readFileSync(path, "utf8");
	const match = text.match(new RegExp(`^\\s*${key}\\s*=\\s*(\\d+)\\s*$`, "m"));
	assert.ok(match, `${path}: ${key}`);
	return Number(match[1]);
}

const files = [
	"agent/compose/strfry.conf.tmpl",
	"server/strfry/strfry.conf",
	"deploy/island/strfry.conf",
];

test("шаблон установщика совпадает с официальным релеем и островом: 256K / 512K", () => {
	const event = files.map((path) => limit(path, "maxEventSize"));
	const frame = files.map((path) => limit(path, "maxWebsocketPayloadSize"));
	assert.deepEqual(event, [262144, 262144, 262144]);
	assert.deepEqual(frame, [524288, 524288, 524288]);
	for (let i = 0; i < files.length; i += 1) {
		assert.ok(frame[i] >= event[i], files[i]);
	}
});
