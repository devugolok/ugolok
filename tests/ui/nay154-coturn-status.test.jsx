// NAY-154. Карточка «Свой TURN» не пишет «неизвестно», если креды выданы
// или голос уже шёл через этот TURN, даже когда /status не перечисляет coturn.
import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { cleanup, render, screen, fireEvent } from "@testing-library/preact";
import Settings from "../../src/ui/screens/settings.jsx";
import { login, lock, currentUser, privKeySig, dbKeySig } from "../../src/ui/signals/auth.js";
import { setLocale, t } from "../../src/ui/signals/i18n.js";
import { place, DEFAULT_PLACE } from "../../src/ui/signals/place.js";
import { db } from "../../src/core/store/database.js";
import { DEFAULT_SETTINGS, saveUiSettings } from "../../src/domain/settings/ui-settings.js";
import {
	setSelfHostedTurnPairing,
	resetTurnCredentialsCache,
} from "../../src/domain/settings/bootstrap-endpoints.js";
import { recordConnectedMediaPath, resetConnectedMediaPath } from "../../src/domain/calls/call-media-path.js";

const PRIV = new Uint8Array(32).fill(7);
const MISSING = () => t("profile.selfHosted.turnServiceMissing");
const FROM_CREDS = () => t("profile.selfHosted.turnServiceFromCreds");
const FROM_CALL = () => t("profile.selfHosted.turnServiceFromCall");
const LISTED = (state) => t("profile.selfHosted.turnService", { state });

async function seedPairing(over = {}) {
	await saveUiSettings(
		currentUser.value.id,
		privKeySig.value,
		dbKeySig.value,
		{
			...DEFAULT_SETTINGS,
			language: "ru",
			selfHostedServer: {
				host: "turn.isle.example",
				port: 8443,
				token: "deadbeef",
				fingerprint: "cafe0001",
				pairedAt: 1,
				ownTurn: true,
				...over,
			},
		},
		async () => ({ ok: true }),
	);
	setSelfHostedTurnPairing({
		host: "turn.isle.example",
		port: 8443,
		token: "deadbeef",
		ownTurn: true,
	});
}

describe("NAY-154: coturn на карточке своего сервера", () => {
	beforeEach(async () => {
		setLocale("ru");
		resetConnectedMediaPath();
		resetTurnCredentialsCache();
		setSelfHostedTurnPairing(null);
		place.value = { kind: "settings", tab: "network" };
		if (!db.isOpen()) await db.open();
		login("ab".repeat(32), "tester", PRIV);
		await db.table("uiSettings").clear();
		await seedPairing();
	});

	afterEach(async () => {
		cleanup();
		vi.unstubAllGlobals();
		resetConnectedMediaPath();
		resetTurnCredentialsCache();
		setSelfHostedTurnPairing(null);
		lock();
		place.value = DEFAULT_PLACE;
		if (db.isOpen()) await db.table("uiSettings").clear();
	});

	test("без статуса и без следов службы остаётся «неизвестно»", async () => {
		render(<Settings />);
		await screen.findByText(MISSING());
	});

	test("креды выданы, в статусе нет coturn — не «неизвестно»", async () => {
		vi.stubGlobal("fetch", async (url) => {
			const href = String(url);
			if (href.includes("/turn-credentials")) {
				return {
					ok: true,
					status: 200,
					json: async () => ({
						username: "1700000000",
						password: "secret",
						ttl: 3600,
						uris: ["turn:turn.isle.example:3478?transport=udp"],
					}),
				};
			}
			if (href.includes("/status")) {
				return {
					ok: true,
					status: 200,
					json: async () => ({
						version: "dev",
						uptimeSeconds: 9,
						services: [{ Service: "relay", State: "running" }],
					}),
				};
			}
			throw new Error(`unexpected fetch ${href}`);
		});
		render(<Settings />);
		await screen.findByText(FROM_CREDS());
		expect(screen.queryByText(MISSING())).toBeNull();
	});

	test("голос шёл через этот TURN — не «неизвестно»", async () => {
		recordConnectedMediaPath({
			kind: "relay",
			label: "relay/udp → srflx/udp",
			relayHost: "turn.isle.example",
			seq: 1,
		});
		render(<Settings />);
		await screen.findByText(FROM_CALL());
		expect(screen.queryByText(MISSING())).toBeNull();
	});

	test("после перечитывания статуса coturn из массива виден как running", async () => {
		vi.stubGlobal("fetch", async (url) => {
			const href = String(url);
			if (href.includes("/status")) {
				return {
					ok: true,
					status: 200,
					json: async () => ({
						version: "dev",
						uptimeSeconds: 9,
						services: [
							{ Service: "relay", State: "running" },
							{ Service: "coturn", State: "running" },
						],
					}),
				};
			}
			if (href.includes("/turn-credentials")) {
				return {
					ok: true,
					status: 200,
					json: async () => ({
						username: "1700000000",
						password: "secret",
						ttl: 3600,
						uris: ["turn:turn.isle.example:3478?transport=udp"],
					}),
				};
			}
			throw new Error(`unexpected fetch ${href}`);
		});
		render(<Settings />);
		await screen.findByText(FROM_CREDS());
		fireEvent.click(screen.getByRole("button", { name: t("profile.selfHosted.refreshStatusButton") }));
		await screen.findByText(t("profile.selfHosted.turnStatusReread"));
		expect(screen.getAllByText(LISTED("running")).length).toBeGreaterThanOrEqual(2);
		expect(screen.queryByText(MISSING())).toBeNull();
		expect(screen.queryByText(FROM_CREDS())).toBeNull();
	});
});
