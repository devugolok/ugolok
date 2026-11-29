// Разбор тега ID3v2 (v2.2, v2.3, v2.4) в начале mp3: обложка (APIC/PIC),
// название (TIT2/TT2), исполнитель (TPE1/TP1), альбом (TALB/TAL).
// Чистая функция над байтами — тесты без DOM; чтение байтов — audio-tags.js.

const HEADER = 10;

// Полный размер тега (заголовок + тело + футер), если в начале есть «ID3»;
// иначе 0. Нужен, чтобы дочитать ровно тег, а не файл целиком.
export function id3TagSize(head) {
	if (!head || head.length < HEADER || head[0] !== 0x49 || head[1] !== 0x44 || head[2] !== 0x33) return 0;
	const size = syncsafe(head, 6);
	const footer = head[5] & 0x10 ? HEADER : 0;
	return HEADER + size + footer;
}

function syncsafe(b, o) {
	return ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
}

function u32(b, o) {
	return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

// Снятие «unsynchronisation» (0xFF 0x00 → 0xFF) — v2.3 на весь тег.
function unsync(bytes) {
	const out = new Uint8Array(bytes.length);
	let n = 0;
	for (let i = 0; i < bytes.length; i++) {
		out[n++] = bytes[i];
		if (bytes[i] === 0xff && bytes[i + 1] === 0x00) i++;
	}
	return out.subarray(0, n);
}

const DECODERS = ["latin1", "utf-16", "utf-16be", "utf-8"];

function decodeText(bytes, enc) {
	try {
		return new TextDecoder(DECODERS[enc] ?? "latin1").decode(bytes).replace(/\0+$/, "").split("\0")[0].trim();
	} catch {
		return "";
	}
}

// Конец строки с нулём в кодировке enc (у UTF-16 — двойной ноль на чётной позиции).
function terminator(bytes, from, enc) {
	if (enc === 1 || enc === 2) {
		for (let i = from; i + 1 < bytes.length; i += 2) if (bytes[i] === 0 && bytes[i + 1] === 0) return i;
		return bytes.length;
	}
	const i = bytes.indexOf(0, from);
	return i === -1 ? bytes.length : i;
}

function picture(body, v22) {
	const enc = body[0];
	let p = 1;
	let mime;
	if (v22) {
		const fmt = String.fromCharCode(body[1], body[2], body[3]).toLowerCase();
		mime = fmt === "png" ? "image/png" : "image/jpeg";
		p = 4;
	} else {
		const end = body.indexOf(0, p);
		if (end === -1) return null;
		mime = new TextDecoder("latin1").decode(body.subarray(p, end)).toLowerCase() || "image/jpeg";
		if (!mime.includes("/")) mime = `image/${mime === "jpg" ? "jpeg" : mime}`;
		p = end + 1;
	}
	const type = body[p];
	p += 1;
	const descEnd = terminator(body, p, enc);
	p = descEnd + (enc === 1 || enc === 2 ? 2 : 1);
	if (p >= body.length) return null;
	return { type, mime, bytes: body.slice(p) };
}

export function parseId3(tag) {
	const size = id3TagSize(tag);
	if (!size) return null;
	const major = tag[3];
	if (major < 2 || major > 4) return null;
	const flags = tag[5];
	let body = tag.subarray(HEADER, Math.min(tag.length, HEADER + syncsafe(tag, 6)));
	if (major < 4 && flags & 0x80) body = unsync(body);
	let p = 0;
	// Расширенный заголовок пропускаем (v2.3 — размер без себя, v2.4 — syncsafe с собой).
	if (major >= 3 && flags & 0x40 && body.length >= 4) p = major === 4 ? syncsafe(body, 0) : u32(body, 0) + 4;

	const v22 = major === 2;
	const idLen = v22 ? 3 : 4;
	const hdrLen = v22 ? 6 : 10;
	const out = { title: "", artist: "", album: "", cover: null };
	while (p + hdrLen <= body.length) {
		const id = String.fromCharCode(...body.subarray(p, p + idLen));
		if (!/^[A-Z0-9]+$/.test(id)) break; // паддинг нулями — конец кадров
		const len = v22 ? (body[p + 3] << 16) | (body[p + 4] << 8) | body[p + 5] : major === 4 ? syncsafe(body, p + 4) : u32(body, p + 4);
		const fflags = v22 ? 0 : body[p + 9];
		const start = p + hdrLen;
		const end = start + len;
		if (len <= 0 || end > body.length) break;
		let frame = body.subarray(start, end);
		// v2.4: флаги кадра — unsync (0x02) и «длина данных» (0x01, 4 байта впереди).
		if (major === 4) {
			if (fflags & 0x01) frame = frame.subarray(4);
			if (fflags & 0x02) frame = unsync(frame);
		}
		if (id === "TIT2" || id === "TT2") out.title ||= decodeText(frame.subarray(1), frame[0]);
		else if (id === "TPE1" || id === "TP1") out.artist ||= decodeText(frame.subarray(1), frame[0]);
		else if (id === "TALB" || id === "TAL") out.album ||= decodeText(frame.subarray(1), frame[0]);
		else if (id === "APIC" || id === "PIC") {
			const pic = picture(frame, v22);
			// 3 — «передняя обложка»; иначе берём первую попавшуюся.
			if (pic && pic.bytes.length > 0 && (!out.cover || (pic.type === 3 && out.cover.type !== 3))) out.cover = pic;
		}
		p = end;
	}
	return out;
}
