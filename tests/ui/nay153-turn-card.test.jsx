// NAY-153. После звонка карточка «Свой сервер» на том же клиенте убирает
// плашку «звонок не пройдёт», показывает путь и перечитывает статус,
// даже если запрос /status не удался.
import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { cleanup, render, screen, fireEvent } from "@testing-library/preact";
import Settings from "../../src/ui/screens/settings.jsx";
import { login, lock, currentUser, privKeySig, dbKeySig } from "../../src/ui/signals/auth.js";
import { setLocale, t } from "../../src/ui/signals/i18n.js";
import { place, DEFAULT_PLACE } from "../../src/ui/signals/place.js";
import { contacts, profiles } from "../../src/ui/signals/contacts.js";
import { db } from "../../src/core/store/database.js";
import { DEFAULT_SETTINGS, saveUiSettings } from "../../src/domain/settings/ui-settings.js";
import { notePeerActivity, setRequireSessionPresence } from "../../src/domain/messaging/peer-presence.js";
import {
	noteConnectedCallPeer,
	recordConnectedMediaPath,
	resetConnectedMediaPath,
} from "../../src/domain/calls/call-media-path.js";

const PRIV = new Uint8Array(32).fill(7);
const ANNA = "11".repeat(32);
const BORIS = "22".repeat(32);
const WARN = () => t("profile.selfHosted.turnPeersOff");
const ALL_ON = () => t("profile.selfHosted.turnPeersOffEmpty");
const BEFORE = () => t("profile.selfHosted.turnMediaNote");

async function seedPairing() {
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
}

describe("NAY-153: карточка своего сервера после звонка", () => {
	beforeEach(async () => {
		setLocale("ru");
		setRequireSessionPresence(false);
		resetConnectedMediaPath();
		place.value = { kind: "settings", tab: "network" };
		contacts.value = [ANNA, BORIS];
		profiles.value = { [ANNA]: { name: "Анна" }, [BORIS]: { name: "Борис" } };
		if (!db.isOpen()) await db.open();
		login("ab".repeat(32), "tester", PRIV);
		await db.table("uiSettings").clear();
		await db.table("peerPresence").clear();
		await seedPairing();
		const now = Math.floor(Date.now() / 1000);
		await db.table("peerPresence").put({
			ownerPubkey: currentUser.value.id,
			contactPubkey: ANNA,
			lastSeenAt: now - 10_000,
			updatedAt: now,
		});
		await db.table("peerPresence").put({
			ownerPubkey: currentUser.value.id,
			contactPubkey: BORIS,
			lastSeenAt: now - 10_000,
			updatedAt: now,
		});
	});

	afterEach(async () => {
		cleanup();
		vi.unstubAllGlobals();
		resetConnectedMediaPath();
		setRequireSessionPresence(false);
		lock();
		contacts.value = [];
		profiles.value = {};
		place.value = DEFAULT_PLACE;
		if (db.isOpen()) {
			await db.table("uiSettings").clear();
			await db.table("peerPresence").clear();
		}
	});

	test("после пути звонка плашка «не пройдёт» уходит, собеседник звонка считается на сервере", async () => {
		render(<Settings />);
		await screen.findByText(WARN());
		await screen.findByText(BEFORE());

		noteConnectedCallPeer(BORIS);
		recordConnectedMediaPath({
			kind: "relay",
			label: "relay/udp → srflx/udp",
			relayHost: "turn.isle.example",
			seq: 1,
		});

		await screen.findByText(t("profile.selfHosted.turnMediaRelay", { path: "relay/udp → srflx/udp" }));
		await screen.findByText("Борис");
		expect(screen.queryByText(WARN())).toBeNull();
		expect(screen.queryByText(BEFORE())).toBeNull();
		expect(screen.queryByText(ALL_ON())).toBeNull();
		expect(screen.getByText("Анна")).toBeTruthy();
	});

	test("кнопка перечитывает сессии, даже если статус сервера не открылся", async () => {
		vi.stubGlobal("fetch", async () => {
			throw new Error("cert");
		});
		contacts.value = [BORIS];
		render(<Settings />);
		await screen.findByText(WARN());

		const now = Math.floor(Date.now() / 1000);
		await notePeerActivity(currentUser.value.id, BORIS, now, now, { session: true });

		await screen.findByText(ALL_ON());
		expect(screen.queryByText(WARN())).toBeNull();

		fireEvent.click(screen.getByRole("button", { name: t("profile.selfHosted.refreshStatusButton") }));
		await screen.findByText(t("profile.selfHosted.turnStatusReread"));
		expect(screen.getByText(ALL_ON())).toBeTruthy();
		expect(screen.queryByText(WARN())).toBeNull();
	});
});
