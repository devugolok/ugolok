// NAY-143. Карточка «Свой сервер» после соединённого звонка показывает путь,
// а до него — прежний текст.
import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { cleanup, render, screen } from "@testing-library/preact";
import Settings from "../../src/ui/screens/settings.jsx";
import { login, lock, currentUser, privKeySig, dbKeySig } from "../../src/ui/signals/auth.js";
import { setLocale, t } from "../../src/ui/signals/i18n.js";
import { place, DEFAULT_PLACE } from "../../src/ui/signals/place.js";
import { db } from "../../src/core/store/database.js";
import { DEFAULT_SETTINGS, saveUiSettings } from "../../src/domain/settings/ui-settings.js";
import { setSelfHostedTurnPairing } from "../../src/domain/settings/bootstrap-endpoints.js";
import { recordConnectedMediaPath, resetConnectedMediaPath } from "../../src/domain/calls/call-media-path.js";

const PRIV = new Uint8Array(32).fill(7);

describe("NAY-143: путь медиа на карточке «Свой сервер»", () => {
	beforeEach(async () => {
		setLocale("ru");
		resetConnectedMediaPath();
		setSelfHostedTurnPairing(null);
		place.value = { kind: "settings", tab: "network" };
		if (!db.isOpen()) await db.open();
		login("ab".repeat(32), "tester", PRIV);
		await db.table("uiSettings").clear();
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
		resetConnectedMediaPath();
		setSelfHostedTurnPairing(null);
		lock();
		place.value = DEFAULT_PLACE;
		if (db.isOpen()) await db.table("uiSettings").clear();
	});

	test("до звонка остаётся текст «до соединения», после — фактический путь", async () => {
		render(<Settings />);
		await screen.findByText(t("profile.selfHosted.turnMediaNote"));

		setSelfHostedTurnPairing({ host: "turn.isle.example", port: 8443, token: "deadbeef", ownTurn: true });
		recordConnectedMediaPath({
			kind: "relay",
			label: "relay/udp → host/udp",
			relayHost: "turn.isle.example",
			seq: 1,
		});
		await screen.findByText(t("profile.selfHosted.turnMediaRelayOwn", { path: "relay/udp → host/udp" }));
		expect(screen.queryByText(t("profile.selfHosted.turnMediaNote"))).toBeNull();

		recordConnectedMediaPath({
			kind: "direct",
			label: "host/udp → host/udp",
			relayHost: "",
			seq: 2,
		});
		await screen.findByText(t("profile.selfHosted.turnMediaDirect", { path: "host/udp → host/udp" }));

		recordConnectedMediaPath({
			kind: "relay",
			label: "relay/udp → srflx/udp",
			relayHost: "other.example",
			seq: 3,
		});
		await screen.findByText(t("profile.selfHosted.turnMediaRelayOther", { path: "relay/udp → srflx/udp" }));
	});
});
