import { useLayoutEffect, useRef, useState } from "preact/hooks";
import IconMusicNote from "../../icons/music-note.jsx";
import IconVideoCamera from "../../icons/video-camera.jsx";
import IconImage from "../../icons/image-icon.jsx";
import IconFileText from "../../icons/file-text.jsx";
import IconSquaresFour from "../../icons/squares-four.jsx";
import { t } from "../../signals/i18n.js";
import { useFitSteps } from "../../hooks/use-fit-steps.js";
import { useDetailsMenu } from "../../hooks/use-details-menu.js";
import { fitSliceCount } from "./fit-slices.js";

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
// fit — полоса «Файлов»: сначала короткие подписи, хвост в «Ещё», без второй строки и без прокрутки.
export default function MediaSlices({ counts, active = "all", onSelect, onOpen, fit = false }) {
	const filter = typeof onSelect === "function";
	if (fit && filter) return <FittingSlices counts={counts} active={active} onSelect={onSelect} />;
	return <SliceRow counts={counts} active={active} onSelect={onSelect} onOpen={onOpen} />;
}

function SliceRow({ counts, active = "all", onSelect, onOpen }) {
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
						<Icon aria-hidden="true" /> <span class="slice__label">{label}</span>
						{cls === "image" && <span class="slice__label slice__label--short">{t("files.typeImagesShort")}</span>} <span class="slice__n">{n}</span>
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

function FittingSlices({ counts, active, onSelect }) {
	const ref = useRef(null);
	const { ref: menuRef, handleMenuClick } = useDetailsMenu();
	const present = CLASSES.map((c) => ({ ...c, n: countOf(counts, c.cls) })).filter((c) => c.n > 0);
	const items = [
		{ cls: "all", Icon: IconSquaresFour, label: t("files.typeAll"), n: null },
		...present.map(({ cls, Icon, filterKey, n }) => ({ cls, Icon, label: t(filterKey), n })),
	];
	const [compact, setCompact] = useState(false);
	const [visibleCount, setVisibleCount] = useState(items.length);
	const signature = items.map((item) => `${item.cls}:${item.n ?? ""}`).join("|");

	useLayoutEffect(() => {
		const box = ref.current;
		const parent = box?.parentElement;
		if (!box || !parent) return undefined;
		const measure = () => {
			const chips = [...box.querySelectorAll("[data-slice]")];
			const more = box.querySelector("[data-slice-more]");
			if (!more || chips.length === 0) return;
			const available = parent.clientWidth;
			if (available < 8) return;
			box.classList.remove("is-compact");
			for (const chip of chips) chip.hidden = false;
			more.hidden = true;
			const gap = Number.parseFloat(getComputedStyle(box).columnGap || getComputedStyle(box).gap) || 0;
			let widths = chips.map((chip) => chip.getBoundingClientRect().width);
			let nextCompact = false;
			let count = fitSliceCount(widths, available, { gap, moreWidth: 0 });
			if (count < chips.length) {
				nextCompact = true;
				box.classList.add("is-compact");
				widths = chips.map((chip) => chip.getBoundingClientRect().width);
				count = fitSliceCount(widths, available, { gap, moreWidth: 0 });
			}
			if (count < chips.length) {
				more.hidden = false;
				const moreWidth = more.getBoundingClientRect().width;
				count = fitSliceCount(widths, available, { gap, moreWidth });
			}
			box.classList.toggle("is-compact", nextCompact);
			chips.forEach((chip, index) => {
				chip.hidden = index >= count;
			});
			more.hidden = count >= chips.length;
			setCompact((prev) => (prev === nextCompact ? prev : nextCompact));
			setVisibleCount((prev) => (prev === count ? prev : count));
		};
		measure();
		let cancelFonts = false;
		document.fonts?.ready?.then(() => {
			if (!cancelFonts) measure();
		});
		if (typeof ResizeObserver === "undefined") {
			return () => {
				cancelFonts = true;
			};
		}
		const ro = new ResizeObserver(measure);
		ro.observe(parent);
		return () => {
			cancelFonts = true;
			ro.disconnect();
		};
	}, [signature]);

	const rest = items.slice(visibleCount);
	const restActive = rest.some((item) => item.cls === active);

	return (
		<div ref={ref} class={`media-slices media-slices--fit${compact ? " is-compact" : ""}`} style={{ "--gap": "var(--space-2xs)" }}>
			{items.map(({ cls, Icon, label, n }, index) => (
				<button
					key={cls}
					type="button"
					class="slice"
					data-slice=""
					hidden={index >= visibleCount}
					aria-pressed={active === cls}
					onClick={() => onSelect(cls)}
					aria-label={n == null ? label : `${label} ${n}`}
					title={label}
				>
					<Icon aria-hidden="true" /> <span class="slice__label">{label}</span>
					{cls === "image" && <span class="slice__label slice__label--short">{t("files.typeImagesShort")}</span>}
					{n != null && <span class="slice__n">{n}</span>}
				</button>
			))}
			<details class="menu" ref={menuRef} onClick={handleMenuClick} data-slice-more="" hidden={rest.length === 0}>
				<summary class="slice" aria-pressed={restActive} aria-label={t("shell.sectionMore")}>
					{t("shell.sectionMore")}
				</summary>
				<div class="menu-pop">
					{rest.map(({ cls, Icon, label, n }) => (
						<button key={cls} type="button" aria-current={active === cls ? "true" : undefined} onClick={() => onSelect(cls)}>
							<Icon aria-hidden="true" />
							{label}
							{n != null && <span class="slice__n">{n}</span>}
						</button>
					))}
				</div>
			</details>
		</div>
	);
}
