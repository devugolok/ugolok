// Шаринг поддерева (CONTRACTS.md/DESIGN.md, этап 53 И6, задачи 6.1/6.5) —
// по прямому образцу domain/content/channel-access.js's sendViewGrant +
// domain/content/moderation.js's banMember (этапы 30/33), включая уже
// один раз найденный и исправленный живым E2E класс бага (П-А,
// CONTRACTS.md): d-тег гранта ОБЯЗАН быть уникален на читателя+версию,
// иначе второй читатель замещает грант первого на relay.
import { sign } from "../../core/crypto/sign.js";
import { wrap as nip59Wrap } from "../../core/crypto/nip59.js";
import { generateSubtreeKey, encryptShareGrant, encryptSubtreeOp, deriveShareFileKey } from "../../core/crypto/share-key.js";
import { deriveMasterSecret, opaqueDTag } from "../../core/crypto/derivation.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { liveChildrenOf, walkLiveNodes, ROOT_ID, TRASH_ID } from "./tree.js";
import { loadShareMeta, saveShareMeta, saveShareKey, getShareKey, addShareGrantee, removeShareGrantee, listShareGrantees, getFileKey } from "./store.js";
import { getManifest, getRange, putStream } from "./content.js";
import { recordBlobs } from "../uploads/journal.js";
import { DomainError } from "../errors.js";
import { carriedTimes } from "./node-times.js";
import { verifyPlaintextAgainstManifest } from "./local-originals.js";
import { sanitizeServerHint } from "./servers.js";

export const FILE_SHARE_GRANT_KIND = 30075;
// Приватный слух внутри gift wrap (kind 1059), не отдельное событие на relay.
// 3015 свободен (3014 — удаление контакта). Получатель по нему забывает долю:
// без слуха отзыв виден только владельцу, а папка остаётся у читателя навсегда.
export const FILE_SHARE_REVOKE_KIND = 3015;
// regular kind, journal операций расшаренного поддерева (CONTRACTS.md,
// этап 53 И6) — routing-тег #h ЕДИНОБУКВЕННЫЙ (NIP-12, урок этапа 30:
// "#channel" не индексируется).
export const FILE_SUBTREE_OP_KIND = 3008;

// Куда залита копия для читателей. В узле дерева поля нет (mkNode его не читает) —
// оно едет в зашифрованной операции, как plaintextDigest. Без адреса читатель
// спрашивает только свой активный blossom и получает 404, хотя файл лежит на другом.
export function shareBlobServers(serverUrl) {
	const servers = sanitizeServerHint(serverUrl);
	return servers.length ? { servers } : {};
}

// Честная перезаливка файла ПОД КЛЮЧОМ, ПРОИЗВОДНЫМ от subtreeKey
// (CONTRACTS.md/DESIGN.md, этап 53 И6, задача 6.6b — закрытие находки
// 6.6): владелец расшифровывает СВОЙ блоб СВОИМ ключом (files_keys, как
// обычно), пересчитывает дайджест ОТКРЫТОГО текста (нужен как info для
// HKDF — дайджест ШИФРОТЕКСТА появился бы только ПОСЛЕ шифрования,
// циркулярность), заливает ЗАНОВО под производным ключом. Новый
// manifestDigest НЕ совпадает со старым (владельца) — читатель никогда
// не видит блоб владельца напрямую.
// opts.readLocalOriginal(blob, size) -> Uint8Array|null — оригинал, ещё лежащий на устройстве
// (domain/files/local-originals.js). Есть и сверился с манифестом — не скачиваем файл обратно
// (живой прогон 0.0.27: на телефоне это и было основной задержкой). Нет/не сверился — как раньше.
export async function reuploadUnderShareKey(ownerPubkey, dbKey, node, subtreeKeyHex, opts) {
	// opts.onFileProgress(доля 0..1) — прогресс ЭТОГО файла: чтение оригинала — первая половина, заливка копии — вторая.
	const { onFileProgress, readLocalOriginal, ...netOpts } = opts;
	opts = netOpts;
	const ownerFileKey = await getFileKey(ownerPubkey, dbKey, node.blob);
	const manifest = await getManifest(node.blob, opts);
	let plaintext = null;
	if (readLocalOriginal && ownerFileKey) {
		try {
			const local = await readLocalOriginal(node.blob, manifest.size);
			if (local && verifyPlaintextAgainstManifest(local, manifest, ownerFileKey)) plaintext = local;
		} catch {
			plaintext = null;
		}
	}
	if (plaintext) {
		onFileProgress?.(0.5);
	} else {
		plaintext = await getRange(manifest, ownerFileKey, 0, manifest.size, {
			...opts,
			onProgress: onFileProgress ? (p) => onFileProgress(0.5 * (p?.bytesTotal ? p.bytesDone / p.bytesTotal : 0)) : undefined,
		});
	}
	const plaintextDigest = bytesToHex(sha256(plaintext));
	const derivedKey = deriveShareFileKey(subtreeKeyHex, plaintextDigest);
	const { manifestDigest, blobs } = await putStream(plaintext, {
		...opts,
		name: node.name.value,
		mime: manifest.mime,
		fileKey: derivedKey,
		onProgress: onFileProgress ? (p) => p?.phase === "upload" && onFileProgress(0.5 + 0.5 * (p.bytesTotal ? p.bytesSent / p.bytesTotal : 0)) : undefined,
	});
	onFileProgress?.(1);
	// ТЗ-03: перезаливка в долю — тоже занятое место (тот же файл под тем же производным
	// ключом даёт тот же блоб: журнал не дублирует запись, а дополняет цель).
	await recordBlobs(blobs, { purpose: "share", target: opts.journalTarget ?? node.id, name: node.name.value, server: opts.serverUrl });
	return { blob: manifestDigest, plaintextDigest };
}

function countLiveFiles(treeState, nodeId) {
	let n = 0;
	const starts = [...liveChildrenOf(treeState, nodeId)];
	for (const { id } of walkLiveNodes(treeState, starts)) {
		const node = treeState.nodes.get(id);
		if (node.kind === "file") n += 1;
	}
	return n;
}

// Текущее содержимое nodeId (рекурсивно, только живые узлы) как пачка
// синтетических create-операций для Mount.state НОВОГО читателя (CONTRACTS.md
// 6.1: "снимок ОДИН РАЗ..., не переигровка сырых операций"). Прямые дети
// nodeId получают parentId=ROOT_ID (виртуальный корень доли — Mount.state
// использует ТУ ЖЕ tree.js-машинерию, у которой ROOT_ID жёстко "$root");
// более глубокие потомки сохраняют СВОИ реальные id/parentId без изменений.
// Файлы (kind:"file") честно перезаливаются (reuploadUnderShareKey выше) —
// op несёт NОВЫЙ blob + plaintextDigest (транзитное поле, только для
// файлов, tree.js's applyOp его игнорирует). Папки — как раньше, без I/O.
export async function snapshotSubtree(ownerPubkey, dbKey, treeState, nodeId, subtreeKeyHex, label, opts = {}) {
	// opts.onShareProgress({ done, total, name, fraction }) — сколько файлов уже скопировано для читателей
	// (fraction — общий прогресс 0..1 с учётом текущего файла). Без него поведение прежнее.
	const { onShareProgress, ...netOpts } = opts;
	opts = netOpts;
	const total = countLiveFiles(treeState, nodeId);
	let done = 0;
	const ops = [];
	const starts = [...liveChildrenOf(treeState, nodeId)].map((id) => ({ id, parentId: ROOT_ID }));
	for (const { id, parentId } of walkLiveNodes(treeState, starts)) {
		const node = treeState.nodes.get(id);
		if (node.kind === "file") {
			const report = (f) => onShareProgress?.({ done, total, name: node.name.value, fraction: total ? (done + f) / total : 1 });
			report(0);
			const { blob, plaintextDigest } = await reuploadUnderShareKey(ownerPubkey, dbKey, node, subtreeKeyHex, { ...opts, journalTarget: nodeId, onFileProgress: onShareProgress ? report : undefined });
			done += 1;
			report(0);
			ops.push({ type: "create", id, kind: "file", blob, parentId, name: node.name.value, origin: node.origin.value, label, plaintextDigest, ...carriedTimes(node), ...shareBlobServers(opts.serverUrl) });
		} else {
			ops.push({ type: "create", id, kind: node.kind, blob: null, parentId, name: node.name.value, origin: node.origin.value, label, ...carriedTimes(node) });
		}
	}
	return ops;
}

// Транслирует ОДНУ пачку Op[] всем текущим читателям доли — ОДНО событие,
// шифруется ОДИН раз subtreeKey (ALGO.MD §12: "публикация — O(1), не
// O(k)" — получатели читают ОДНО и то же, не попарно). Вызывается и для
// снимка при share(), и для обычных операций внутри доли (6.4).
export async function publishSubtreeOps(ownerPrivKey, rootId, subtreeKeyHex, version, ops, publish) {
	if (ops.length === 0) return;
	const content = encryptSubtreeOp(JSON.stringify(ops), subtreeKeyHex, version);
	const event = sign({ kind: FILE_SUBTREE_OP_KIND, content, tags: [["h", rootId]], created_at: Math.floor(Date.now() / 1000) }, ownerPrivKey);
	await requirePublishOk(publish, event);
}

async function requirePublishOk(publish, event) {
	const result = await publish(event);
	if (!result.ok) {
		if (result.reason) throw new Error(result.reason);
		throw new DomainError("relay отклонил публикацию", "errors.relayRejected");
	}
}

async function sendShareGrant(ownerPubkey, ownerPrivKey, nodeId, subtreeKeyHex, version, readerPubkey, publish, folderName) {
	const content = encryptShareGrant(nodeId, subtreeKeyHex, version, ownerPrivKey, readerPubkey, folderName);
	const masterSecret = deriveMasterSecret(ownerPrivKey);
	const dTag = opaqueDTag(masterSecret, FILE_SHARE_GRANT_KIND, `${nodeId}:${readerPubkey}:${version}`);
	const event = sign(
		{ kind: FILE_SHARE_GRANT_KIND, content, tags: [["d", dTag], ["p", readerPubkey]], created_at: Math.floor(Date.now() / 1000) },
		ownerPrivKey,
	);
	await requirePublishOk(publish, event);
}

// Если nodeId ещё не расшарен — генерирует НОВЫЙ subtreeKey, версия 1.
// Если уже расшарен — переиспользует ТЕКУЩИЙ ключ/версию (добавление
// читателя не требует ротации, только новую обёртку ДЛЯ НЕГО — m+k, не
// m·k, CONTRACTS.md 6.1). Идемпотентно: pubkey, уже имеющий грант этой
// версии, не переспрашивается повторно. treeState/label — только если
// добавлен хотя бы ОДИН новый читатель: снимок ТЕКУЩЕГО содержимого
// публикуется ЗАНОВО при каждом расширении списка читателей (не только
// при первом share()) — иначе читатель, присоединившийся позже, не
// увидел бы уже существующее содержимое (CONTRACTS.md 6.1). Republish
// избыточен для СТАРЫХ читателей (тот же снимок ещё раз), но безвреден —
// merge() идемпотентен, "рутина, не квадратично" (n мал для этого класса
// операции — расшаривание, не массовая загрузка).
export async function share(ownerPubkey, ownerPrivKey, dbKey, treeState, nodeId, pubkeys, label, publish, opts = {}) {
	let meta = await loadShareMeta(ownerPubkey, nodeId, dbKey);
	let version;
	let subtreeKeyHex;
	if (!meta) {
		version = 1;
		subtreeKeyHex = bytesToHex(generateSubtreeKey());
		await saveShareMeta(ownerPubkey, nodeId, version, dbKey);
		await saveShareKey(ownerPubkey, nodeId, version, subtreeKeyHex, dbKey);
	} else {
		version = meta.currentVersion;
		subtreeKeyHex = await getShareKey(ownerPubkey, nodeId, version, dbKey);
	}

	const existingGrantees = new Set(await listShareGrantees(ownerPubkey, nodeId));
	const newReaders = pubkeys.filter((pubkey) => !existingGrantees.has(pubkey));

	// Порядок важен: СНАЧАЛА снимок (перезаливка файлов — минуты) и его публикация, ПОТОМ гранты.
	// Раньше грант уходил первым: получатель видел долю сразу, открывал её и находил пустую папку, а
	// если перезаливка падала — грант и «читатель» уже были записаны, и повторный share() снимок больше
	// не слал (читатель считался обслуженным). Теперь при сбое ничего не записано, и повтор безопасен.
	// Хранимые relay-события снимка получатель подтянет подпиской #h, как только смонтирует долю.
	if (newReaders.length > 0) {
		const snapshotOps = await snapshotSubtree(ownerPubkey, dbKey, treeState, nodeId, subtreeKeyHex, label, opts);
		await publishSubtreeOps(ownerPrivKey, nodeId, subtreeKeyHex, version, snapshotOps, publish);
	}
	const folderName = treeState.nodes.get(nodeId)?.name?.value;
	for (const pubkey of newReaders) {
		await sendShareGrant(ownerPubkey, ownerPrivKey, nodeId, subtreeKeyHex, version, pubkey, publish, folderName);
		await addShareGrantee(ownerPubkey, nodeId, pubkey, Date.now());
	}
	return { nodeId, version };
}

// Досинхронизация уже расшаренной папки: до появления живой синхронизации (share-sync.js) правки владельца
// внутри доли читателям не уходили вовсе — у них осталось то, что было на момент выдачи доступа. Повторно
// публикуем текущее содержимое (create идемпотентен, файлы под ключом доли дают тот же блоб) и переносим в
// корзину читателя то, что у владельца сейчас в корзине (обратимо, как и обычное удаление; пачка ограничена).
// Возвращает число переданных операций; null — папка не расшарена. События режутся на пачки по
// RESYNC_CHUNK операций: одно событие relay ограничено по размеру (maxEventSize).
const RESYNC_CHUNK = 40;
const RESYNC_TRASH_LIMIT = 500;

export async function resyncShare(ownerPubkey, ownerPrivKey, dbKey, treeState, nodeId, label, publish, opts = {}) {
	const meta = await loadShareMeta(ownerPubkey, nodeId, dbKey);
	if (!meta) return null;
	const subtreeKeyHex = await getShareKey(ownerPubkey, nodeId, meta.currentVersion, dbKey);

	const ops = await snapshotSubtree(ownerPubkey, dbKey, treeState, nodeId, subtreeKeyHex, label, opts);

	let trashed = 0;
	for (const node of treeState.nodes.values()) {
		if (trashed >= RESYNC_TRASH_LIMIT) break;
		if (node.purged || String(node.id).startsWith("$")) continue;
		let cur = node.par.value;
		let inTrash = false;
		for (let steps = 0; steps < 128 && cur !== null && cur !== undefined; steps++) {
			if (cur === TRASH_ID) {
				inTrash = true;
				break;
			}
			cur = treeState.nodes.get(cur)?.par.value;
		}
		if (!inTrash) continue;
		ops.push({ type: "setPar", id: node.id, value: TRASH_ID, label });
		trashed += 1;
	}

	for (let i = 0; i < ops.length; i += RESYNC_CHUNK) {
		await publishSubtreeOps(ownerPrivKey, nodeId, subtreeKeyHex, meta.currentVersion, ops.slice(i, i + RESYNC_CHUNK), publish);
	}
	return ops.length;
}

// Слух отозванному: версия, которую он знал. Новая ему не выдаётся.
// Доставка обязана пройти до снятия читателя у владельца: иначе экран уже
// показывает «никого нет», а папка у человека остаётся. Сбой — исключение,
// читатель в списке, повтор отзыва шлёт слух ещё раз.
export function buildShareRevokeRumor(nodeId, version) {
	return { kind: FILE_SHARE_REVOKE_KIND, content: JSON.stringify({ nodeId, version }), tags: [], created_at: Math.floor(Date.now() / 1000) };
}

async function notifyShareRevoked(ownerPrivKey, nodeId, version, revokedPubkey, publish) {
	const giftWrap = nip59Wrap(buildShareRevokeRumor(nodeId, version), ownerPrivKey, revokedPubkey);
	await requirePublishOk(publish, giftWrap);
}

// Ротация ключа + переиздача ВСЕМ читателям КРОМЕ отозванного (буквально
// banMember, этап 33). Старый ключ у владельца не стираем: уже скачанные
// байты им расшифровываются (MATH.md §6.4), и свои файлы владельца живут
// под его ключом, не под ключом доли. Отозванному уходит приватный слух:
// приложение забывает долю и ключи, поэтому папка и файлы в ней больше не
// открываются. Копия «сохранить себе» — уже его файл, её отзыв не трогает.
export async function revoke(ownerPubkey, ownerPrivKey, dbKey, nodeId, revokedPubkey, publish, folderName) {
	const meta = await loadShareMeta(ownerPubkey, nodeId, dbKey);
	if (!meta) return; // не расшарен — нечего отзывать

	const vOld = meta.currentVersion;
	const vNew = vOld + 1;
	const newKeyHex = bytesToHex(generateSubtreeKey());
	await saveShareKey(ownerPubkey, nodeId, vNew, newKeyHex, dbKey);
	await saveShareMeta(ownerPubkey, nodeId, vNew, dbKey);

	const grantees = await listShareGrantees(ownerPubkey, nodeId);
	const remaining = grantees.filter((p) => p !== revokedPubkey);
	for (const pubkey of remaining) {
		await sendShareGrant(ownerPubkey, ownerPrivKey, nodeId, newKeyHex, vNew, pubkey, publish, folderName);
	}
	await notifyShareRevoked(ownerPrivKey, nodeId, vOld, revokedPubkey, publish);
	await removeShareGrantee(ownerPubkey, nodeId, revokedPubkey);
}

// «Закрыть доступ всем» (раздел «Общие», лист «Доступ»): одна ротация ключа и ни одного нового гранта —
// вместо n вызовов revoke() (n ротаций и переиздание тем, кого всё равно сейчас отзовём). Каждому
// бывшему читателю — тот же слух, что у revoke(). Старый ключ владельца остаётся.
// Запись files_shares остаётся: повторный share() продолжит с новой версией, бывшие читатели её не знают.
// Возвращает число отозванных читателей (0 — папка не расшарена или читателей не было).
export async function revokeAll(ownerPubkey, ownerPrivKey, dbKey, nodeId, publish) {
	const meta = await loadShareMeta(ownerPubkey, nodeId, dbKey);
	if (!meta) return 0;
	const grantees = await listShareGrantees(ownerPubkey, nodeId);
	if (grantees.length === 0) return 0;
	const vOld = meta.currentVersion;
	const vNew = vOld + 1;
	await saveShareKey(ownerPubkey, nodeId, vNew, bytesToHex(generateSubtreeKey()), dbKey);
	await saveShareMeta(ownerPubkey, nodeId, vNew, dbKey);
	for (const pubkey of grantees) await notifyShareRevoked(ownerPrivKey, nodeId, vOld, pubkey, publish);
	for (const pubkey of grantees) await removeShareGrantee(ownerPubkey, nodeId, pubkey);
	return grantees.length;
}
