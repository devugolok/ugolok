// Одноразовый (и повторяемый) генератор иконок из ассетов Phosphor.
// Запуск: node scripts/gen-icons.mjs
//
// Почему генератор, а не рукописные файлы: 71 иконка × 2 начертания —
// это ровно тот объём, где ручное копирование path'ов гарантированно
// даёт опечатку, которую никто не заметит, пока иконка не окажется на
// экране. Скрипт ещё и проверяет, что каждое имя реально существует в
// наборе, — подстановки "похожей" иконки быть не может.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const ASSETS = "node_modules/@phosphor-icons/core/assets";
const OUT = "src/ui/icons";

// файл проекта -> имя иконки в Phosphor. Порядок алфавитный, чтобы diff
// генерации был читаемым.
const MAP = {
	"activity-log": "notebook",
	"arrow-left": "arrow-left",
	"arrow-right": "arrow-right",
	archive: "archive",
	bookmark: "bookmark-simple",
	bell: "bell",
	calendar: "calendar-blank",
	camera: "camera",
	"calendar-x": "calendar-x",
	"chat-bubble": "chat-circle",
	check: "check",
	"check-square": "check-square",
	"check-circle": "check-circle",
	"chevron-down": "caret-down",
	"chevron-left": "caret-left",
	"chevron-right": "caret-right",
	"chevron-up": "caret-up",
	circle: "circle",
	clock: "clock",
	compass: "compass",
	confetti: "confetti",
	copy: "copy",
	"corner-back": "arrow-u-up-left",
	cross: "x",
	download: "download-simple",
	"dots-horizontal": "dots-three",
	"dots-vertical": "dots-three-vertical",
	"envelope-closed": "envelope",
	empty: "empty",
	eraser: "eraser",
	exit: "sign-out",
	eye: "eye",
	"eye-slash": "eye-slash",
	eyes: "eyes",
	"file-audio": "file-audio",
	"file-doc": "file-doc",
	"file-image": "file-image",
	"file-pdf": "file-pdf",
	"file-text": "file-text",
	"file-video": "file-video",
	"file-xls": "file-xls",
	fire: "fire",
	flag: "flag",
	folder: "folder",
	folders: "folders",
	"folder-plus": "folder-plus",
	"format-bold": "text-b",
	"format-code": "code",
	"format-code-block": "code-block",
	"format-heading": "text-h",
	"format-italic": "text-italic",
	"format-link": "link",
	"format-list": "list-bullets",
	"format-list-numbers": "list-numbers",
	"format-quote": "quotes",
	"format-redo": "arrow-clockwise",
	"format-undo": "arrow-counter-clockwise",
	funnel: "funnel",
	gear: "gear",
	globe: "globe",
	"hand-fist": "hand-fist",
	"hand-heart": "hand-heart",
	"hand-peace": "hand-peace",
	"hands-clapping": "hands-clapping",
	"hands-praying": "hands-praying",
	handshake: "handshake",
	hash: "hash",
	heart: "heart",
	"help-circle": "question",
	"image-icon": "image",
	"image-square": "image-square",
	"paragraph": "paragraph",
	"corners-in": "corners-in",
	"info-circle": "info",
	key: "key",
	lightning: "lightning",
	"lock-closed": "lock",
	"log-out": "sign-out",
	"magnifying-glass": "magnifying-glass",
	"zoom-in": "magnifying-glass-plus",
	"zoom-out": "magnifying-glass-minus",
	microphone: "microphone",
	"microphone-slash": "microphone-slash",
	menu: "list",
	minimize: "arrows-in-simple",
	maximize: "arrows-out-simple",
	moon: "moon",
	"music-note": "music-note",
	"nav-next": "caret-right",
	"nav-prev": "caret-left",
	"note-pencil": "note-pencil",
	paperclip: "paperclip",
	pencil: "pencil-simple",
	people: "users",
	"person-add": "user-plus",
	person: "user",
	"phone-call": "phone",
	"phone-hangup": "phone-disconnect",
	"player-pause": "pause",
	"player-play": "play",
	plus: "plus",
	power: "power",
	"quick-room-people": "users-three",
	reader: "article",
	"repeat-once": "repeat-once",
	repeat: "repeat",
	restore: "arrow-counter-clockwise",
	shuffle: "shuffle",
	scissors: "scissors",
	scroll: "scroll",
	"share-network": "share-network",
	share: "export",
	send: "paper-plane-tilt",
	server: "hard-drives",
	shield: "shield-check",
	smiley: "smiley",
	"smiley-angry": "smiley-angry",
	"smiley-meh": "smiley-meh",
	"smiley-melting": "smiley-melting",
	"smiley-nervous": "smiley-nervous",
	"smiley-sad": "smiley-sad",
	"smiley-wink": "smiley-wink",
	"smiley-x-eyes": "smiley-x-eyes",
	"speaker-loud": "speaker-high",
	square: "square",
	star: "star",
	stop: "stop",
	"squares-four": "squares-four",
	sun: "sun",
	"thumbs-down": "thumbs-down",
	"thumbs-up": "thumbs-up",
	trash: "trash",
	upload: "upload-simple",
	"view-list": "list-bullets",
	"user-badge": "identification-badge",
	vault: "vault",
	"video-camera": "video-camera",
	"voice-broadcast": "broadcast",
	warning: "warning",
	wave: "hand-waving",
	waveform: "waveform",
};

// Залитое начертание — только там, где есть состояние "включено".
// Даёт дополнительный файл <имя>-fill.jsx рядом с обычным.
const FILLED = ["star", "bell", "chat-bubble", "smiley", "heart", "thumbs-up", "fire", "eyes", "check-circle"];

function componentName(stem) {
	return "Icon" + stem.split(/[-_]/).map((p) => p[0].toUpperCase() + p.slice(1)).join("");
}

function readPath(phosphorName, weight) {
	const suffix = weight === "regular" ? "" : `-${weight}`;
	const file = join(ASSETS, weight, `${phosphorName}${suffix}.svg`);
	if (!existsSync(file)) {
		throw new Error(`нет ассета: ${file} — проверь имя в MAP по https://phosphoricons.com/`);
	}
	const svg = readFileSync(file, "utf8");
	// Ассеты Phosphor — один <path> внутри <svg fill="currentColor">.
	// Если формат когда-нибудь изменится (несколько путей, <circle>),
	// падаем громко, а не молча теряем часть рисунка.
	const paths = [...svg.matchAll(/<path[^>]*\sd="([^"]+)"/g)].map((m) => m[1]);
	if (paths.length !== 1) {
		throw new Error(`${file}: ожидался ровно один <path>, найдено ${paths.length}`);
	}
	if (/<(circle|rect|line|polyline|polygon|ellipse)\b/.test(svg.replace(/<rect[^>]*fill="none"[^>]*\/>/g, ""))) {
		throw new Error(`${file}: в ассете есть фигуры кроме <path> — базовый Icon их не отрисует`);
	}
	return paths[0];
}

function emit(stem, phosphorName, weight) {
	const d = readPath(phosphorName, weight);
	const fileStem = weight === "regular" ? stem : `${stem}-${weight}`;
	const name = weight === "regular" ? componentName(stem) : componentName(stem) + "Fill";
	const body = `// Phosphor Icons (MIT) — ${phosphorName}, начертание ${weight}.
// Сгенерировано scripts/gen-icons.mjs. Руками не править: правка
// потеряется при следующей генерации. Менять — в таблице MAP скрипта.
import Icon from "./icon.jsx";

const PATH =
\t"${d}";

export default function ${name}(props) {
\treturn <Icon path={PATH} {...props} />;
}
`;
	writeFileSync(join(OUT, `${fileStem}.jsx`), body);
	return fileStem;
}

const written = [];
for (const [stem, phosphorName] of Object.entries(MAP)) {
	written.push(emit(stem, phosphorName, "regular"));
}
for (const stem of FILLED) {
	written.push(emit(stem, MAP[stem], "fill"));
}
console.log(`сгенерировано ${written.length} файлов`);
