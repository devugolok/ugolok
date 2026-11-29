// Мультиустройство (FEATURE-SPECS/MULTIDEVICE.md, вариант A, п.1) — какой deviceId кладём
// в MLS-credential ("pubkey:deviceId") и в тег ["device", id] объявления kind 443.
//
// Было: всегда getOrCreateDeviceId() — метка БРАУЗЕРА (таблица deviceIdentity), общая для
// всех аккаунтов этого браузера и переживающая выход. Браузер, потерявший MLS-состояние
// (выход/очистка/новый вход), публиковал НОВЫЙ пакет с ТЕМ ЖЕ deviceId — а в группах уже
// сидел мёртвый лист с этой identity, и ts-mls отказывал в добавлении («уже участник»).
// Переписка застревала навсегда (живой случай 2026-11-03, лист 66bb).
//
// Стало:
//  1) есть свой ownKeyPackage — берём deviceId из его credential (пакет мог уже уйти
//     в чей-то Welcome — менять id под живым пакетом нельзя);
//  2) пакета нет, но есть группы — id из СВОЕГО листа в группе (истина), иначе id браузера
//     (устаревший путь: группы созданы с ним);
//  3) ни пакета, ни групп — СВЕЖИЙ случайный id: этот вход начинает с чистого листа.
// Метку браузера по-прежнему используют files.js/uploads.js — она про устройство, не про MLS.
import { bytesToHex } from "@noble/hashes/utils.js";
import { db } from "../../core/store/database.js";
import { fromEncryptedRow } from "../../core/store/encrypted-table.js";
import { keyPackageDeviceId, deserializeState, listMemberDevices, ownLeafIndex } from "../../core/crypto/mls-session.js";
import { getOrCreateDeviceId } from "../identity/device.js";

export async function getMlsDeviceId(ownerPubkey, dbKey) {
	const row = await db.table("ownKeyPackage").get(ownerPubkey);
	if (row) {
		try {
			const id = keyPackageDeviceId(fromEncryptedRow(row, dbKey)?.wireBytes);
			if (id) return id;
		} catch {
			// битая строка — ниже, как будто пакета нет
		}
	}
	const groupRow = await db.table("mlsGroups").where("ownerPubkey").equals(ownerPubkey).first();
	if (groupRow) {
		try {
			const state = deserializeState(fromEncryptedRow(groupRow, dbKey).state);
			const mine = ownLeafIndex(state);
			const leaf = listMemberDevices(state).find((l) => l.leafIndex === mine);
			if (leaf?.deviceId) return leaf.deviceId;
		} catch {
			// не расшифровать/не разобрать — устаревший путь ниже
		}
		return getOrCreateDeviceId();
	}
	// Без кэша в памяти намеренно: выход и повторный вход в той же вкладке обязаны
	// получить НОВЫЙ id (иначе снова «тот же id — мёртвый лист»). Первый же записанный
	// ownKeyPackage или созданная группа закрепляют выбранный id (пп. 1 и 2).
	return bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
}

