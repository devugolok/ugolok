import { useEffect, useState } from "preact/hooks";
import { useFitSteps } from "../../hooks/use-fit-steps.js";
import MediaSlices from "./media-slices.jsx";
import { CollectionTile, AttachmentRow, ForeignFileNote } from "../attachment-view.jsx";
import { activeManifestIsForeign } from "../../../domain/files/active-manifest-probe.js";
import { isRememberedForeignDigest, isRememberedLocalDigest } from "../../../domain/files/foreign-blob.js";
import { currentUser } from "../../signals/auth.js";
import { classOf } from "../../../domain/media/media-ref.js";
import { t } from "../../signals/i18n.js";
import { enqueueBackgroundDownloads } from "../../../domain/files/background-download.js";
import IconImage from "../../icons/image-icon.jsx";
import IconVideoCamera from "../../icons/video-camera.jsx";
import IconMusicNote from "../../icons/music-note.jsx";
import IconFileText from "../../icons/file-text.jsx";
import IconViewList from "../../icons/view-list.jsx";
import IconSquaresFour from "../../icons/squares-four.jsx";
import IconCross from "../../icons/cross.jsx";

const TYPE_MODE = {
	image: { labelKey: "files.typeImages", Icon: IconImage },
	video: { labelKey: "files.typeVideo", Icon: IconVideoCamera },
	audio: { labelKey: "files.typeAudio", Icon: IconMusicNote },
	other: { labelKey: "files.typeDocs", Icon: IconFileText },
};

export const MODE_BAR_STEPS = ["is-compact", "is-wrapped"];

// NAY-161 / NAY-165. Вкладка и лента решают одинаково и для ролика, и для
// картинки. Сервер из дескриптора или локальная копия — плитка. Нельзя
// открыть — фраза, не кнопка. Пока зонд не ответил, плитка остаётся.
function FilterCell({ item, layout, onOpenItem }) {
	const attachment = item.attachment;
	const visual = attachment.type === "video" || attachment.type === "image";
	const digest = attachment.manifestDigest;
	const [blocked, setBlocked] = useState(() => visual && isRememberedForeignDigest(digest) && !isRememberedLocalDigest(digest));

	useEffect(() => {
		if (!visual) return;
		if (isRememberedLocalDigest(digest)) {
			setBlocked(false);
			return;
		}
		if (isRememberedForeignDigest(digest)) {
			setBlocked(true);
			return;
		}
		let cancelled = false;
		activeManifestIsForeign(digest, attachment.servers).then((yes) => {
			if (!cancelled) setBlocked(yes);
		});
		return () => {
			cancelled = true;
		};
	}, [visual, digest, attachment.servers]);

	if (visual && blocked) return <ForeignFileNote kind={attachment.type === "video" ? "video" : "image"} />;
	const open = () => onOpenItem(item);
	if (layout === "grid") return <CollectionTile attachment={attachment} onOpen={open} />;
	return <AttachmentRow attachment={attachment} at={itemTime(item)} own={itemOwn(item)} onOpen={open} />;
}

// HEADERS (CONTRACTS.md §HEADERS), этап 1 — общий "браузер вложений",
// переиспользуется chat.jsx/channel.jsx (вкладка "Посты")/channel-chat.jsx
// вместо тройного копирования одной и той же разметки (тот же принцип, что
// useVoiceRecording/ComposeAttachButtons — "три места обязаны быть
// одинаковыми"). counts считается ЗДЕСЬ, из полного items (не
// предфильтрованного вызывающей стороной) — единственный источник правды
// и для счётчика чипа, и для фактического списка, чтобы они не разошлись.
// typeFilter/layout — состояние экрана-вызывающего (компонент stateless).
// Время и «моё ли» элемента: пара {message|post, attachment} из трёх лент
// (чат — sentAt/senderPubkey, общий чат канала и записи — createdAt/authorPubkey).
function itemTime(i) {
	const src = i.message ?? i.post;
	return src?.sentAt ?? src?.createdAt;
}
function itemOwn(i) {
	const src = i.message ?? i.post;
	const author = src?.senderPubkey ?? src?.authorPubkey;
	return author ? author === currentUser.value.id : null;
}

export default function AttachmentSlices({ items, typeFilter, onSelectType, layout, onLayoutChange, onOpenItem, children }) {
	// all: items.length — тот же ключ, что files.jsx's typeCounts (TypeFilterBar
	// читает counts["all"] для числа на чипе "Все"; без него чип всегда
	// показывал 0, найдено живой проверкой).
	// Фоновая докачка вложений этой ленты (background-download.js): ключ —
	// число и последний digest, чтобы не ставить заново на каждый рендер.
	// Полоса режима: не влезла в строку — «Смотреть» до иконки, а если и так
	// переносится — скругление поменьше (пилюля на две строки резала углы).
	const modeBarRef = useFitSteps(MODE_BAR_STEPS);
	const lastDigest = items.length > 0 ? items[items.length - 1].attachment.manifestDigest : "";
	useEffect(() => {
		if (items.length > 0) enqueueBackgroundDownloads(items.map((i) => i.attachment));
	}, [items.length, lastDigest]);

	const counts = { all: items.length, audio: 0, video: 0, image: 0, other: 0 };
	for (const item of items) {
		const cls = classOf(item.attachment.mime);
		if (cls in counts) counts[cls]++;
	}

	// Пусто -> ничего не рендерится (тот же принцип, что у зон Screen, и то
	// же поведение, что было у старого MediaButtons: "Все" — не самоцель,
	// без единого вложения показывать чип не для чего). Текстовый чат/канал
	// без вложений — обычный случай, не должен получать постоянную полосу
	// ради одного неактивного чипа.
	if (items.length === 0) return children;

	return (
		<>
			<div class="attachment-slices-bar">
				<MediaSlices counts={counts} active={typeFilter} onSelect={onSelectType} />
			</div>
			{typeFilter === "all" ? (
				children
			) : (
				(() => {
					const filtered = items.filter((i) => classOf(i.attachment.mime) === typeFilter);
					return (
						<>
							<div ref={modeBarRef} class="mode-bar row" style={{ "--gap": "var(--space-xs)", "--align": "center" }}>
								<span class="mode-bar__title">
									{(() => {
										const Icon = TYPE_MODE[typeFilter].Icon;
										return <Icon aria-hidden="true" />;
									})()}
									{t(TYPE_MODE[typeFilter].labelKey)}
									<span class="mode-bar__n">({filtered.length})</span>
								</span>
								<span class="grow" />
								<div class="seg seg--icons" role="group" aria-label={t("files.viewToggleAria")}>
									<button
										type="button"
										class="seg__opt"
										aria-label={t("files.viewListAria")}
										aria-pressed={layout === "list"}
										title={t("files.viewListAria")}
										onClick={() => onLayoutChange("list")}
									>
										<IconViewList />
									</button>
									<button
										type="button"
										class="seg__opt"
										aria-label={t("files.viewGridAria")}
										aria-pressed={layout === "grid"}
										title={t("files.viewGridAria")}
										onClick={() => onLayoutChange("grid")}
									>
										<IconSquaresFour />
									</button>
								</div>
								<button type="button" class="icon-btn rigid" aria-label={t("files.clearTypeFilterAria")} onClick={() => onSelectType("all")}>
									<IconCross />
								</button>
							</div>
							{layout === "grid" ? (
								<div class="mgrid">
									{filtered.map((i, idx) => (
										<FilterCell key={`${i.attachment.manifestDigest}#${idx}`} item={i} layout="grid" onOpenItem={onOpenItem} />
									))}
								</div>
							) : (
								<div class="att-list">
									{filtered.map((i, idx) => (
										<FilterCell key={`${i.attachment.manifestDigest}#${idx}`} item={i} layout="list" onOpenItem={onOpenItem} />
									))}
								</div>
							)}
						</>
					);
				})()
			)}
		</>
	);
}
