// ТЗ-03 — привязка журнала загрузок к сеансу. Импортируется побочным эффектом из
// app.jsx: при входе журнал получает ключи, при блокировке — отвязывается.
// Доменный код (attachments.js, files/*) с UI-сигналами не связан и пишет в журнал
// через domain/uploads/journal.js, который без привязки просто ничего не делает.
import { effect, signal } from "@preact/signals";
import { currentUser, dbKeySig, masterSecretSig } from "./auth.js";
import { publish, fetchJournalEvents, ensureConnected } from "./transport.js";
import { privKeySig } from "./auth.js";
import { deriveJournalKey, deriveJournalSigner } from "../../core/crypto/derivation.js";
import { scheduleQuotaRefresh } from "./quota.js";
import { getOrCreateDeviceId } from "../../domain/identity/device.js";
import { bindJournal, unbindJournal, pullJournal, listFreed, removeUploads, listUploads } from "../../domain/uploads/journal.js";

let generation = 0;

// Хеши блобов, стёртых с сервера («освободить место»): по ним «Файлы» помечают узел.
export const freedDigests = signal(new Set());

// Когда файл был залит: единственная настоящая отметка времени у файла «Файлов» —
// запись журнала загрузок (op "add", поле at) по хешу манифеста = node.blob. У узлов
// дерева времени нет (метки Лампорта), у чужих долей журнала нет — там даты не будет.
export const uploadedAtByHash = signal(new Map());

export function uploadDatesFrom(rows) {
	const map = new Map();
	for (const r of rows ?? []) if (r?.hash && Number.isFinite(r.at)) map.set(r.hash, r.at);
	return map;
}

export async function refreshFreed() {
	try {
		freedDigests.value = new Set(await listFreed());
	} catch {
		// журнал не привязан / база недоступна — пометок просто нет
	}
	try {
		uploadedAtByHash.value = uploadDatesFrom(await listUploads());
	} catch {
		// то же — без дат
	}
}

// Сервер ответил 404 на байты файла: их там больше нет (освобождены с другого
// устройства или пропали). Ставим ту же пометку «стёрто с сервера», что и
// «освободить место», — через журнал, поэтому файл исчезает из «Файлов» и на
// других устройствах. Без журнала — хотя бы до перезагрузки на этом.
export async function markBlobGone(hash) {
	if (!hash) return;
	freedDigests.value = new Set([...freedDigests.value, hash]);
	await removeUploads([hash], { markFreed: true }).catch(() => {});
	await refreshFreed();
	if (!freedDigests.value.has(hash)) freedDigests.value = new Set([...freedDigests.value, hash]);
}

effect(() => {
	const user = currentUser.value;
	const dbKey = dbKeySig.value;
	const master = masterSecretSig.value;
	const gen = ++generation;
	if (!user || !dbKey || !master) {
		unbindJournal();
		freedDigests.value = new Set();
		return;
	}
	getOrCreateDeviceId()
		.then((deviceId) => {
			if (gen !== generation) return; // за это время вышли/сменили аккаунт
			bindJournal({
				ownerPubkey: user.id,
				dbKey,
				journalKey: deriveJournalKey(master),
				journalSigner: deriveJournalSigner(master),
				deviceId,
				publish: (event) => publish(event),
				// ТЗ-04: заливка или освобождение места изменили квоту — спросить сервер заново
				onChanged: () => scheduleQuotaRefresh(),
			});
			refreshFreed();
		})
		.catch(() => {});
});

// Догрузка пачек с relay — ТОЛЬКО по требованию (экран хранилища), не при запуске.
export async function pullUploadJournal(options = {}) {
	const user = currentUser.value;
	if (user && privKeySig.value && dbKeySig.value) {
		await ensureConnected(user.id, privKeySig.value, dbKeySig.value);
	}
	return pullJournal({ fetchEvents: fetchJournalEvents, ...options });
}
