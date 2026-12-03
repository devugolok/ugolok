// Диагностика контактов для «Скопировать отчёт» (экран «Диагностика»): состояния отношений,
// последние kind 3 / kind 10000 и журнал контактов. Только pubkey (по 8 знаков), метки времени и
// имена состояний — без приветствий, имён, текстов уведомлений и любых ключей.

const NOTES_MAX = 60;
const notes = [];

// Короткие технические заметки рантайма («chat-open от не-контакта», «тихо ушло в outbox»):
// кольцевой буфер в памяти, живёт до перезагрузки, как журнал загрузки.
export function recordContactDiag(kind, peer, detail = "", at = Date.now()) {
	notes.push({ at, kind, peer: peer ? String(peer).slice(0, 8) : null, detail: String(detail).slice(0, 200) });
	if (notes.length > NOTES_MAX) notes.shift();
}

export function getContactDiagNotes() {
	return notes.slice();
}

export function resetContactDiagForTests() {
	notes.length = 0;
}

function iso(sec) {
	return Number.isFinite(sec) && sec > 0 ? new Date(sec * 1000).toISOString() : "—";
}

function isoMs(ms) {
	return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : "—";
}

// relationships: [{peer, state, resolvedAt, sentAt}] (runtime.snapshot()),
// listEvents: [{kind, created_at, tags, content}] — kind 3 / 10000 / 30078 владельца из таблицы
// events. Закрытые части (NIP-44 самому себе) не расшифровываются: только факт «закрыт».
// journal: [{category, titleKey, occurredAt}] — записи журнала уведомлений.
export function contactDiagnosticsLines({ relationships = [], listEvents = [], journal = [], extraNotes = getContactDiagNotes() } = {}) {
	const lines = ["# контакты"];
	const counts = {};
	for (const r of relationships) counts[r.state] = (counts[r.state] ?? 0) + 1;
	lines.push(`relationships ${relationships.length}: ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(" ") || "—"}`);
	for (const r of [...relationships].sort((a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0)).slice(0, 80)) {
		lines.push(`  ${String(r.peer).slice(0, 8)} ${r.state} resolvedAt=${iso(r.resolvedAt)} sentAt=${iso(r.sentAt)}`);
	}
	const lists = [...listEvents].sort((a, b) => b.created_at - a.created_at).slice(0, 10);
	lines.push(`списки kind 3 / 10000 / 30078: ${listEvents.length}`);
	for (const e of lists) {
		const p = (e.tags ?? []).filter((tag) => tag[0] === "p").length;
		lines.push(`  kind ${e.kind} created_at=${iso(e.created_at)} p=${p}${e.content ? " закрыт" : ""}`);
	}
	const entries = [...journal].filter((j) => j.category === "contacts").sort((a, b) => b.occurredAt - a.occurredAt).slice(0, 30);
	lines.push(`журнал контактов: ${entries.length}`);
	for (const j of entries) lines.push(`  ${isoMs(j.occurredAt)} ${j.titleKey ?? "—"}`);
	if (extraNotes.length > 0) {
		lines.push("заметки рантайма:");
		for (const n of extraNotes.slice(-30)) lines.push(`  ${isoMs(n.at)} ${n.kind}${n.peer ? ` ${n.peer}` : ""}${n.detail ? ` — ${n.detail}` : ""}`);
	}
	return lines;
}
