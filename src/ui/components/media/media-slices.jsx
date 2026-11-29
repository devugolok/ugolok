import IconMusicNote from "../../icons/music-note.jsx";
import IconVideoCamera from "../../icons/video-camera.jsx";
import IconImage from "../../icons/image-icon.jsx";
import IconFileText from "../../icons/file-text.jsx";
import IconSquaresFour from "../../icons/squares-four.jsx";
import { t } from "../../signals/i18n.js";
import { useFitSteps } from "../../hooks/use-fit-steps.js";

// Срезы по типу вложения — ОДИН компонент на все экраны (файлы, чат, канал,
// общий чат канала, пост, карточка поста): таблетки с иконкой, подписью и
// числом. Два режима:
//   onSelect — фильтр: «Все» + типы, выбранный нажат (aria-pressed);
//   onOpen   — открыть просмотрщик с этим типом (пост, карточка поста).
// Показываются только типы, которые реально есть (count > 0).
const CLASSES = [
	{ cls: "image", Icon: IconImage, filterKey: "files.typeImages", openKey: "media.buttons.images" },
	{ cls: "video", Icon: IconVideoCamera, filterKey: "files.typeVideo", openKey: "media.buttons.video" },
	{ cls: "audio", Icon: IconMusicNote, filterKey: "files.typeAudio", openKey: "media.buttons.audio" },
	{ cls: "other", Icon: IconFileText, filterKey: "files.typeDocs", openKey: "media.buttons.files" },
];
const SLICE_STEPS = ["is-compact"];
// Старый формат счётчиков — Int32Array [audio, video, image, other].
const LEGACY_INDEX = { audio: 0, video: 1, image: 2, other: 3 };

// counts: {all, image, video, audio, other} числами, {audio, video, image,
// file} булевыми или Int32Array(4) — все три формата уже ходят по коду.
function countOf(counts, cls) {
	if (!counts) return 0;
	if (cls in counts) return typeof counts[cls] === "number" ? counts[cls] : counts[cls] ? 1 : 0;
	if (cls === "other" && "file" in counts) return counts.file ? 1 : 0;
	return counts[LEGACY_INDEX[cls]] ?? 0;
}

// Не помещаются в одну строку — подписи прячутся, остаются иконки и числа
// (use-fit-steps.js); подпись остаётся доступным именем и подсказкой.
export default function MediaSlices({ counts, active = "all", onSelect, onOpen }) {
	const ref = useFitSteps(SLICE_STEPS);
	const present = CLASSES.map((c) => ({ ...c, n: countOf(counts, c.cls) })).filter((c) => c.n > 0);
	const filter = typeof onSelect === "function";
	if (!filter && present.length === 0) return null;
	return (
		<div ref={ref} class="media-slices row" style={{ "--gap": "var(--space-2xs)" }}>
			{filter && (
				<button type="button" class="slice" aria-pressed={active === "all"} onClick={() => onSelect("all")} title={t("files.typeAll")}>
					<IconSquaresFour aria-hidden="true" /> <span class="slice__label">{t("files.typeAll")}</span>
				</button>
			)}
			{present.map(({ cls, Icon, filterKey, openKey, n }) => {
				const label = t(filter ? filterKey : openKey);
				const body = (
					<>
						<Icon aria-hidden="true" /> <span class="slice__label">{label}</span> <span class="slice__n">{n}</span>
					</>
				);
				return filter ? (
					<button key={cls} type="button" class="slice" aria-pressed={active === cls} onClick={() => onSelect(cls)} aria-label={`${label} ${n}`} title={label}>
						{body}
					</button>
				) : (
					<button key={cls} type="button" class="slice" onClick={() => onOpen(cls)} aria-label={`${label} ${n}`} title={label}>
						{body}
					</button>
				);
			})}
		</div>
	);
}
