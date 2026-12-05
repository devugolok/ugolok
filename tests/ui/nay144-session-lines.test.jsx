// NAY-144. Карточка сессий «Свой сервер» не показывает сразу
// «сессии нет — звонок не пройдёт» и «у всех сессия есть».
import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { cleanup, render, screen } from "@testing-library/preact";
import Settings from "../../src/ui/screens/settings.jsx";
import { login, lock, currentUser, privKeySig, dbKeySig } from "../../src/ui/signals/auth.js";
import { setLocale, t } from "../../src/ui/signals/i18n.js";
import { place, DEFAULT_PLACE } from "../../src/ui/signals/place.js";
import { contacts, profiles } from "../../src/ui/signals/contacts.js";
import { db } from "../../src/core/store/database.js";
import { DEFAULT_SETTINGS, saveUiSettings } from "../../src/domain/settings/ui-settings.js";

const PRIV = new Uint8Array(32).fill(7);
const ANNA = "11".repeat(32);
const BORIS = "22".repeat(32);
const WARN = () => t("profile.selfHosted.turnPeersOff");
const ALL_ON = () => t("profile.selfHosted.turnPeersOffEmpty");
const NONE_ON = () => t("profile.selfHosted.turnPeersOnEmpty");

async function seedPresence(rows) {
	const now = Math.floor(Date.now() / 1000);
	await db.table("peerPresence").clear();
	for (const row of rows) {
		await db.table("peerPresence").put({
			ownerPubkey: currentUser.value.id,
			contactPubkey: row.pk,
			lastSeenAt: now - row.ageSec,
			updatedAt: now,
		});
	}
}

describe("NAY-144: строки сессии на карточке «Свой сервер»", () => {
	beforeEach(async () => {
		setLocale("ru");
		place.value = { kind: "settings", tab: "network" };
		contacts.value = [ANNA, BORIS];
		profiles.value = { [ANNA]: { name: "Анна" }, [BORIS]: { name: "Борис" } };
		if (!db.isOpen()) await db.open();
		login("ab".repeat(32), "tester", PRIV);
		await db.table("uiSettings").clear();
		await db.table("peerPresence").clear();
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
				},
			},
			async () => ({ ok: true }),
		);
	});

	afterEach(async () => {
		cleanup();
		lock();
		contacts.value = [];
		profiles.value = {};
		place.value = DEFAULT_PLACE;
		if (db.isOpen()) {
			await db.table("uiSettings").clear();
			await db.table("peerPresence").clear();
		}
	});

	test("у всех сессия есть — предупреждение про звонок не показывается", async () => {
		await seedPresence([
			{ pk: ANNA, ageSec: 20 },
			{ pk: BORIS, ageSec: 30 },
		]);
		render(<Settings />);
		await screen.findByText(ALL_ON());
		expect(screen.queryByText(WARN())).toBeNull();
		expect(screen.getByText("Анна")).toBeTruthy();
		expect(screen.getByText("Борис")).toBeTruthy();
		expect(screen.queryByText(NONE_ON())).toBeNull();
	});

	test("сессии нет только у части — видно предупреждение, а не «у всех есть»", async () => {
		await seedPresence([
			{ pk: ANNA, ageSec: 20 },
			{ pk: BORIS, ageSec: 10_000 },
		]);
		render(<Settings />);
		await screen.findByText(WARN());
		expect(screen.queryByText(ALL_ON())).toBeNull();
		expect(screen.getByText("Анна")).toBeTruthy();
		expect(screen.getByText("Борис")).toBeTruthy();
	});

	test("сессии нет ни у кого — предупреждение есть, «у всех есть» нет", async () => {
		await seedPresence([
			{ pk: ANNA, ageSec: 10_000 },
			{ pk: BORIS, ageSec: 10_000 },
		]);
		render(<Settings />);
		await screen.findByText(WARN());
		await screen.findByText(NONE_ON());
		expect(screen.queryByText(ALL_ON())).toBeNull();
	});
});
