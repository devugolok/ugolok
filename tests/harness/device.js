import "fake-indexeddb/auto";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { getPublicKey } from "../../src/core/crypto/keys.js";
import { deriveMasterSecret, deriveDbKey } from "../../src/core/crypto/derivation.js";
import { db } from "../../src/core/store/database.js";
import { saveUiSettings } from "../../src/domain/settings/ui-settings.js";
import { toEncryptedRow } from "../../src/core/store/encrypted-table.js";
import { CONTACT_RELATIONSHIPS_PLAINTEXT_FIELDS } from "../../src/core/store/table-fields.js";
import {
	ensureConnected,
	publishToContact,
	fetchDeviceKeyPackages,
	refreshGroupMessageSubscription,
	nextLamportTick,
	publish,
	refreshChannelContentSubscription,
} from "../../src/ui/signals/transport.js";
import {
	createGroupAction,
	addGroupMemberAction,
	discoveryProfiles,
	contacts,
	incomingRequests,
	outgoingRequests,
	sendContactRequestAction,
	acceptContactRequestAction,
	removeContactAction,
} from "../../src/ui/signals/contacts.js";
import {
	createChannel,
	listOwnedChannels,
	listSubscribedChannels,
	listAvailableChannels,
	subscribeToChannelAction,
	unsubscribeFromChannelAction,
} from "../../src/domain/content/channel.js";
import { createDraftPost, publishPost } from "../../src/domain/content/post.js";
import { addComment, getCommentsTree } from "../../src/domain/content/comments.js";
import { sendChannelMessage } from "../../src/domain/content/channel-chat.js";
import { loadChannelChatWindow } from "../../src/core/sync/lazy-channel.js";
import { addVisibilityGroup } from "../../src/domain/content/channel-visibility.js";
import { sendChatMessageAction, deleteChatForeverAction } from "../../src/ui/signals/chats.js";
import { ensureOwnKeyPackagePublished, getChatHistory } from "../../src/domain/messaging/chat.js";
import { publishDiscoverySettings } from "../../src/domain/discovery/discovery.js";
import { isDiscoveryExpiryTimerActive, connState, resumeTransport } from "../../src/ui/signals/transport.js";
import { sign } from "../../src/core/crypto/sign.js";
import { lock } from "../../src/ui/signals/auth.js";
import { reconnectWithNewSettings } from "../../src/ui/signals/transport.js";
import { initFiles, createFolder } from "../../src/ui/signals/files.js";
import { shareFolder } from "../../src/ui/signals/shares.js";
import { activeMountRootIds } from "../../src/ui/signals/mounts.js";
import { syncLog } from "../../src/ui/signals/sync-log.js";
import { t as translate } from "../../src/ui/signals/i18n.js";

let privKey = null;
let ownerPubkey = null;
let dbKey = null;
let groupDecryptWarns = 0;
let pendingConnect = null;

const originalWarn = console.warn.bind(console);
console.warn = (...args) => {
	const text = args
		.map((part) => (part instanceof Error ? `${part.name}: ${part.message}` : String(part)))
		.join(" ");
	if (text.includes("не удалось обработать входящее сообщение группы") || text.includes("gen in the past")) {
		groupDecryptWarns += 1;
	}
	originalWarn(...args);
};

const handlers = {
	async init({ privKeyHex, relayUrl }) {
		privKey = hexToBytes(privKeyHex);
		ownerPubkey = bytesToHex(getPublicKey(privKey));
		dbKey = deriveDbKey(deriveMasterSecret(privKey));
		await db.open();
		// ensureConnected читает relay-список ТОЛЬКО из локального uiSettings —
		// без этой затравки она уйдёт в bootstrap-обнаружение по реальным
		// build-адресам (CONTRACTS.md, "Этап 73.2 — device.js").
		await saveUiSettings(ownerPubkey, privKey, dbKey, { relayUrls: [{ url: relayUrl, read: true, write: true }] }, async () => ({ ok: true }));
		return { ownerPubkey };
	},

	// Обходит реальный протокол заявок (CONTACTS-FSM.md) прямой записью в
	// contactRelationships — тот же уровень допущения, что и в существующих
	// юнит-тестах (chat.test.js и т.п.), которые тоже сеют состояние напрямую,
	// когда протокол заявок не является предметом теста. Без "CONTACT"
	// isKnownContact() отклонит Welcome (DESIGN.md, "Этап 25" §4, AC-IB-01) —
	// он уйдёт в inboxRequests вместо автопринятия, что 73.2's "счастливый
	// путь" не собирается проверять (это отдельный, уже покрытый функционал).
	async becomeContact({ peerPubkey }) {
		const now = Math.floor(Date.now() / 1000);
		await db
			.table("contactRelationships")
			.put(toEncryptedRow({ owner: ownerPubkey, peer: peerPubkey, state: "CONTACT", resolvedAt: now, sentAt: null }, CONTACT_RELATIONSHIPS_PLAINTEXT_FIELDS, dbKey));
		return {};
	},

	async connect() {
		await ensureConnected(ownerPubkey, privKey, dbKey);
		return {};
	},

	async send({ contactPubkey, text }) {
		const lamportTs = await nextLamportTick(ownerPubkey);
		const result = await sendChatMessageAction(
			ownerPubkey,
			privKey,
			dbKey,
			contactPubkey,
			text,
			lamportTs,
			(event) => publishToContact(event, contactPubkey),
			fetchDeviceKeyPackages,
			refreshGroupMessageSubscription,
		);
		return { lamportTs, ...result };
	},

	// Каналы: тот же путь, что CreateChannelForm/ChannelsList (channels.jsx) —
	// группа с одним участником -> канал, видимый этой группе -> подписка.
	async createChannelForMember({ name, memberPubkey }) {
		const groupId = await createGroupAction(ownerPubkey, privKey, dbKey, "G", publish);
		await addGroupMemberAction(ownerPubkey, privKey, dbKey, groupId, memberPubkey, publish);
		const { channelId } = await createChannel(ownerPubkey, privKey, dbKey, { name, description: "", rules: "" }, [groupId], publish);
		await refreshChannelContentSubscription(ownerPubkey, dbKey);
		return { channelId };
	},

	// Вариант «группу привязали к каналу уже ПОСЛЕ создания» (так было на боевом реле).
	async createChannelThenAttachGroup({ name, memberPubkey }) {
		const { channelId } = await createChannel(ownerPubkey, privKey, dbKey, { name, description: "", rules: "" }, [], publish);
		await refreshChannelContentSubscription(ownerPubkey, dbKey);
		const groupId = await createGroupAction(ownerPubkey, privKey, dbKey, "G", publish);
		await addGroupMemberAction(ownerPubkey, privKey, dbKey, groupId, memberPubkey, publish);
		await addVisibilityGroup(ownerPubkey, privKey, dbKey, channelId, groupId, publish);
		return { channelId };
	},

	async channelLists() {
		const pick = (rows) => rows.map((r) => ({ id: r.id, name: r.name, role: r.role }));
		return {
			owned: pick(await listOwnedChannels(ownerPubkey, dbKey)),
			subscribed: pick(await listSubscribedChannels(ownerPubkey, dbKey)),
			available: pick(await listAvailableChannels(ownerPubkey, dbKey)),
		};
	},

	async subscribe({ channelId }) {
		await subscribeToChannelAction(ownerPubkey, privKey, channelId, publish);
		return {};
	},

	async publishTestPost({ channelId, text }) {
		const draft = await createDraftPost(ownerPubkey, dbKey, channelId, { text });
		const postId = draft.id ?? draft.postId ?? draft;
		await publishPost(ownerPubkey, privKey, dbKey, postId, publish);
		return { postId };
	},

	async comment({ channelId, postId, text }) {
		await addComment(ownerPubkey, privKey, dbKey, channelId, postId, postId, text, [], publish);
		return {};
	},

	async chatSend({ channelId, text }) {
		await sendChannelMessage(ownerPubkey, privKey, dbKey, channelId, text, [], publish);
		return {};
	},

	async seen({ channelId, postId }) {
		const comments = (await getCommentsTree(ownerPubkey, dbKey, postId)).map((c) => c.text);
		const chat = (await loadChannelChatWindow(ownerPubkey, dbKey, channelId, { limit: 50 })).messages.map((m) => m.text);
		return { comments, chat };
	},

	async unsubscribe({ channelId }) {
		await unsubscribeFromChannelAction(ownerPubkey, privKey, channelId, publish);
		return {};
	},

	async history({ contactPubkey }) {
		return getChatHistory(ownerPubkey, contactPubkey, dbKey);
	},

	async deleteChat({ contactPubkey }) {
		await deleteChatForeverAction(ownerPubkey, privKey, dbKey, contactPubkey, publish, refreshGroupMessageSubscription);
		return {};
	},

	// Как сброс строки ownKeyPackage и повторный вход: групп уже нет, публикуется новый пакет.
	async republishKeyPackage() {
		await db.table("ownKeyPackage").delete(ownerPubkey);
		await ensureOwnKeyPackagePublished(ownerPubkey, privKey, dbKey, publish);
		return {};
	},

	async chatDebug({ contactPubkey }) {
		const history = await getChatHistory(ownerPubkey, contactPubkey, dbKey);
		const groups = await db.table("mlsGroups").where("ownerPubkey").equals(ownerPubkey).toArray();
		return {
			texts: history.map((row) => row.text),
			generations: groups.map((row) => row.generation ?? null),
			groupCount: groups.length,
			warns: groupDecryptWarns,
		};
	},

	// Кнопка «Отправить приглашение ещё раз» видна, пока свои строки в статусе queued.
	async queuedCount({ contactPubkey }) {
		const history = await getChatHistory(ownerPubkey, contactPubkey, dbKey);
		return { count: history.filter((row) => row.status === "queued").length };
	},

	async groupDecryptWarns() {
		return { count: groupDecryptWarns };
	},

	// ТЗ PROCESS-DOCS/BUGS/TZ-LIVE-DELIVERY.md, часть 1. Реальный publishDiscoverySettings,
	// не запись в обход buildDiscoveryEvent. Счётчик — тот же сигнал, что рисует панель.
	async publishDiscovery({ visible, visibleUntil }) {
		await publishDiscoverySettings(
			ownerPubkey,
			privKey,
			dbKey,
			{
				visible: !!visible,
				showChannels: false,
				channelIds: [],
				showBio: false,
				showRules: false,
				visibleUntil: visible ? visibleUntil : 0,
			},
			publish,
		);
		return {};
	},

	async discoveryCount() {
		return { count: discoveryProfiles.value.length };
	},

	async discoveryTimerActive() {
		return { active: isDiscoveryExpiryTimerActive() };
	},

	async lockSession() {
		lock();
		return { active: isDiscoveryExpiryTimerActive() };
	},

	// Реальный путь заявок (не becomeContact). Сигналы — те же, что рисуют список и бейдж.
	async sendContactRequest({ peerPubkey, greeting = "" }) {
		await sendContactRequestAction(peerPubkey, greeting);
		return {};
	},

	async acceptContactRequest({ peerPubkey }) {
		await acceptContactRequestAction(peerPubkey);
		return {};
	},

	async removeContact({ peerPubkey }) {
		await removeContactAction(peerPubkey);
		return {};
	},

	// Вход/повтор входа (login-retry.test.js): ошибка не роняет команду, а возвращается.
	async tryConnect() {
		try {
			await ensureConnected(ownerPubkey, privKey, dbKey);
			return { ok: true };
		} catch (e) {
			return { ok: false, error: String(e?.message ?? e) };
		}
	},

	// Вход без ожидания (login-sequence.test.js): очередь команд не блокируется, пока вход идёт.
	async startConnect() {
		pendingConnect = ensureConnected(ownerPubkey, privKey, dbKey).then(
			() => ({ ok: true }),
			(e) => ({ ok: false, error: String(e?.message ?? e) }),
		);
		return {};
	},

	async awaitConnect() {
		const result = pendingConnect ? await pendingConnect : { ok: false, error: "вход не начат" };
		pendingConnect = null;
		return result;
	},

	// Журнал входа как ключи переводов: текст строки сравнивается с t(key) — локаль не важна.
	async syncLogKeys({ keys = [] } = {}) {
		const norm = (text) => String(text).replace(/\d+/g, "#");
		const byText = new Map(keys.map((key) => [norm(translate(key, { count: 0 })), key]));
		return { keys: syncLog.value.map((row) => byText.get(norm(row.text)) ?? `?${row.text}`) };
	},

	async resume({ reason = "test" } = {}) {
		return { result: resumeTransport(reason) };
	},
	async connState() {
		return { state: connState.value };
	},

	// Публикация после входа: без издателя publish() бросает «нет активного соединения».
	async publishProbe({ text = "probe" }) {
		const event = sign({ kind: 1, created_at: Math.floor(Date.now() / 1000), tags: [], content: text }, privKey);
		try {
			const result = await publish(event);
			return { ok: !!result?.ok, error: result?.ok ? null : String(result?.message ?? result?.reason ?? "") };
		} catch (e) {
			return { ok: false, error: String(e?.message ?? e) };
		}
	},

	// Смена relay в настройках (характеризация разбиения transport.js).
	async switchRelay({ relayUrl }) {
		await saveUiSettings(ownerPubkey, privKey, dbKey, { relayUrls: [{ url: relayUrl, read: true, write: true }] }, async () => ({ ok: true }));
		try {
			await reconnectWithNewSettings(ownerPubkey, privKey, dbKey);
			return { ok: true };
		} catch (e) {
			return { ok: false, error: String(e?.message ?? e) };
		}
	},

	// Общая папка: создать пустую папку в корне и выдать доступ собеседнику.
	async shareNewFolder({ peerPubkey, name }) {
		await initFiles(ownerPubkey, privKey, publish);
		const op = await createFolder(name);
		if (op instanceof Error) return { ok: false, error: op.message };
		const result = await shareFolder(ownerPubkey, privKey, dbKey, op.id, [peerPubkey], publish);
		return { ok: !(result instanceof Error), error: result instanceof Error ? result.message : null, nodeId: op.id };
	},

	async mountRoots() {
		return { rootIds: [...activeMountRootIds.value] };
	},

	async contactSnapshot() {
		return {
			contacts: [...contacts.value],
			incoming: incomingRequests.value.map((s) => s.peerPubkey),
			outgoing: outgoingRequests.value.map((s) => s.peerPubkey),
		};
	},
};

// Команды выполняются строго последовательно, в порядке получения —
// реальная вкладка браузера тоже однопоточна; гонки должны воспроизводиться
// через relay (тайминг доставки), не через порядок обработки IPC.
let queue = Promise.resolve();

process.on("message", ({ id, cmd, args }) => {
	queue = queue.then(async () => {
		const handler = handlers[cmd];
		try {
			if (!handler) throw new Error(`device.js: неизвестная команда "${cmd}"`);
			const result = await handler(args ?? {});
			process.send({ id, ok: true, result });
		} catch (e) {
			process.send({ id, ok: false, error: String(e && e.stack ? e.stack : e) });
		}
	});
});
