import { test } from "node:test";
import assert from "node:assert/strict";
import {
	shouldPromptEnrollment,
	armAutoAnswer,
	consumeAutoAnswer,
	clearAutoAnswer,
	isBiometricCancel,
	bytesToB64,
	b64ToBytes,
	offerCallUnlockEnrollment,
	isCallUnlockDeclined,
	setCallUnlockDeclined,
	shouldArmAutoAnswer,
	AUTO_ANSWER_WINDOW_MS,
} from "../src/domain/auth/call-unlock.js";
import { getPlatform, resetPlatformForTests } from "../src/platform/index.js";

function memoryStorage() {
	const map = new Map();
	return {
		getItem: (k) => (map.has(k) ? map.get(k) : null),
		setItem: (k, v) => map.set(k, String(v)),
		removeItem: (k) => map.delete(k),
	};
}

test("автоответ только после Принять и без отказа", () => {
	assert.equal(shouldArmAutoAnswer({ accepted: false }), false);
	assert.equal(shouldArmAutoAnswer({ accepted: true, declined: true }), false);
	assert.equal(shouldArmAutoAnswer({ accepted: true, declined: false }), true);
	assert.equal(shouldArmAutoAnswer({}), false);
});

test("takePendingCall без принятого звонка — null", async () => {
	resetPlatformForTests();
	assert.equal(await getPlatform().push.takePendingCall(), null);
	resetPlatformForTests();
});

test("предложение привязки только когда палец есть, сейф пуст и человек не отказался", () => {
	assert.equal(shouldPromptEnrollment({ available: true, enrolled: false, declined: false }), true);
	assert.equal(shouldPromptEnrollment({ available: false, enrolled: false, declined: false }), false);
	assert.equal(shouldPromptEnrollment({ available: true, enrolled: true, declined: false }), false);
	assert.equal(shouldPromptEnrollment({ available: true, enrolled: false, declined: true }), false);
});

test("автовзятие трубки живёт одно окно и срабатывает один раз", () => {
	clearAutoAnswer();
	assert.ok(AUTO_ANSWER_WINDOW_MS >= 30000);
	const now = 1_000_000;
	armAutoAnswer(now, AUTO_ANSWER_WINDOW_MS);
	assert.equal(consumeAutoAnswer(now + AUTO_ANSWER_WINDOW_MS - 1), true);
	assert.equal(consumeAutoAnswer(now + 1), false);
	armAutoAnswer(now, AUTO_ANSWER_WINDOW_MS);
	assert.equal(consumeAutoAnswer(now + AUTO_ANSWER_WINDOW_MS), false);
	clearAutoAnswer();
});

test("отмена биометрии отличается от прочих ошибок", () => {
	assert.equal(isBiometricCancel(new Error("cancelled")), true);
	assert.equal(isBiometricCancel(new Error("unavailable")), false);
});

test("ключ переживает base64 туда и обратно", () => {
	const src = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
	assert.deepEqual(b64ToBytes(bytesToB64(src)), src);
});

test("отказ запоминается и следующий вход больше не спрашивает", async () => {
	const storage = memoryStorage();
	const id = "abc";
	let enrolls = 0;
	const vault = {
		async status() {
			return { available: true, enrolled: false };
		},
		async enroll() {
			enrolls += 1;
			throw new Error("cancelled");
		},
	};
	const prompt = { title: "t", subtitle: "s", cancel: "c" };
	assert.equal(await offerCallUnlockEnrollment(id, new Uint8Array([1, 2]), { vault, prompt, storage }), false);
	assert.equal(enrolls, 1);
	assert.equal(isCallUnlockDeclined(id, storage), true);
	assert.equal(await offerCallUnlockEnrollment(id, new Uint8Array([1, 2]), { vault, prompt, storage }), false);
	assert.equal(enrolls, 1);
	setCallUnlockDeclined(id, false, storage);
	vault.enroll = async () => {
		enrolls += 1;
	};
	assert.equal(await offerCallUnlockEnrollment(id, new Uint8Array([1, 2]), { vault, prompt, storage }), true);
	assert.equal(enrolls, 2);
});

test("сбой сейфа не считается отказом и всплывает наверх", async () => {
	const storage = memoryStorage();
	const id = "abc";
	const vault = {
		async status() {
			return { available: true, enrolled: false };
		},
		async enroll() {
			throw new Error("failed");
		},
	};
	await assert.rejects(() => offerCallUnlockEnrollment(id, new Uint8Array([1]), {
		vault,
		prompt: { title: "t", subtitle: "s", cancel: "c" },
		storage,
	}));
	assert.equal(isCallUnlockDeclined(id, storage), false);
});
