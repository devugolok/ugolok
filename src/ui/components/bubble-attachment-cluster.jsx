import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { feedTileRatio } from "../feed-tile-ratio.js";
import { t } from "../signals/i18n.js";
import FileKindIcon from "./file-kind-icon.jsx";
import IconPlayerPlay from "../icons/player-play.jsx";
import { ImageAttachment, ForeignFileNote, formatFileSize, AUDIO_WAVE_HEIGHTS, openWithOrigin } from "./attachment-view.jsx";
import { inferLayout, truncateFileName } from "./bubble-attachment-plan.js";
import { videoPosterStyle, videoPosterUrl } from "./video-poster-style.js";
import { getMemoryCachedUrl } from "../attachment-memory-cache.js";
import { extractVideoPoster, isDarkImageUrl } from "../media/extract-video-poster.js";
import { resolveAttachmentPreviewUrl } from "../../domain/media/attachment-preview-resolver.js";
import { uploadTarget } from "../../domain/files/servers.js";
import { isRememberedForeignDigest, knownForeignAttachment } from "../../domain/files/foreign-blob.js";
import { activeManifestIsForeign } from "../../domain/files/active-manifest-probe.js";


// M:SS — attachment.duration (секунды, MEDIA-PERF-TZ-5.md §3) снят с
// <video>.duration при заливке, дробный. Часы не нужны: видео-вложения чата
// не рассчитаны на часовые ролики, тот же потолок разумности, что у других
// плиток этого файла.
function formatDuration(seconds) {
	const total = Math.max(0, Math.round(seconds));
	const m = Math.floor(total / 60);
	const s = total % 60;
	return `${m}:${String(s).padStart(2, "0")}`;
}

function visibleCap(layout) {
	if (layout === "single") return 1;
	if (layout === "duo") return 2;
	if (layout === "trio") return 3;
	if (layout === "quad") return 4;
	return Infinity;
}

// Соотношение сторон одиночного вложения — CSS-переменная --media-ar (число) и data-fit.
// Серия правок 5 — та же норма, что в ленте канала (feed-tile-ratio.js): от 4:5 до 1.91:1
// пропорция настоящая и картинка видна целиком; за пределами — граница нормы и вписывание
// (data-fit="contain"). Размеров нет (вложения до появления превью) — 16:10 из CSS.
function mediaRatioProps(attachment) {
	const w = attachment?.width;
	const h = attachment?.height;
	if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return {};
	const { ratio, fit } = feedTileRatio(w, h);
	return { style: { "--media-ar": String(Math.round(ratio * 1000) / 1000) }, "data-fit": fit };
}

function VideoTile({ attachment, onOpen, moreCount = 0, onForeign }) {
	const [foreign, setForeign] = useState(() => isRememberedForeignDigest(attachment.manifestDigest));
	const [previewUrl, setPreviewUrl] = useState(null);
	const [cachedPoster, setCachedPoster] = useState(null);
	// Превью от отправителя оказалось почти чёрным (старые Android-отправки до фикса постера) —
	// не показываем его и, если видео уже в памяти, вырезаем кадр сами.
	const [previewDark, setPreviewDark] = useState(false);
	// Порядок: previewDigest (MEDIA-PERF-TZ-5.md §3, новые сообщения) — старый
	// inline attachment.poster (сообщения до этой задачи, синхронно, без сети) —
	// ленивая вырезка кадра из полного видео (см. ниже, только если НЕТ ни того,
	// ни другого — крайний случай, старое сообщение вообще без постера).
	const poster = videoPosterUrl(attachment.poster) || previewUrl || cachedPoster;

	useEffect(() => {
		if (foreign) return;
		let cancelled = false;
		activeManifestIsForeign(attachment.manifestDigest, attachment.servers).then((yes) => {
			if (!cancelled && yes) setForeign(true);
		});
		return () => {
			cancelled = true;
		};
	}, [attachment.manifestDigest, attachment.servers, foreign]);

	useEffect(() => {
		if (foreign) onForeign?.(attachment);
	}, [foreign]);

	useEffect(() => {
		if (foreign) return;
		if (!attachment.previewDigest || videoPosterUrl(attachment.poster)) return;
		let cancelled = false;
		resolveAttachmentPreviewUrl(attachment, { serverUrl: uploadTarget() })
			.then(async (url) => {
				if (cancelled || !url) return;
				if (await isDarkImageUrl(url)) {
					if (!cancelled) setPreviewDark(true);
					return;
				}
				if (!cancelled) setPreviewUrl(url);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [attachment.previewDigest, attachment.previewKey, attachment.poster, foreign]);

	useEffect(() => {
		if (foreign) return;
		if ((attachment.previewDigest && !previewDark) || videoPosterUrl(attachment.poster) || previewUrl || cachedPoster) return;
		const memUrl = attachment.manifestDigest ? getMemoryCachedUrl(attachment.manifestDigest) : null;
		if (!memUrl) return;
		let cancelled = false;
		fetch(memUrl)
			.then((r) => r.blob())
			.then((blob) => extractVideoPoster(new File([blob], attachment.name || "video", { type: attachment.mime || blob.type || "video/mp4" })))
			.then((url) => {
				if (!cancelled && url) setCachedPoster(url);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [attachment.manifestDigest, attachment.previewDigest, attachment.poster, attachment.mime, attachment.name, previewUrl, cachedPoster, previewDark, foreign]);
	// Замечание рисует кластер снаружи сетки. Пустая плитка здесь не остаётся.
	if (foreign) return null;
	const meta = attachment.duration ? formatDuration(attachment.duration) : formatFileSize(attachment.size);
	return (
		<button
			type="button"
			class={`bubble-tile bubble-tile--video${poster ? " has-poster" : ""}`}
			style={videoPosterStyle(poster)}
			onClick={(e) => openWithOrigin(e, attachment, onOpen)}
			aria-label={t("attachment.openVideoAria", { name: truncateFileName(attachment.name) })}
		>
			<span class="bubble-tile-play" aria-hidden="true">
				<IconPlayerPlay />
			</span>
			<span class="bubble-tile-vmeta">
				<span>{t("attachment.videoBadge")}</span>
				<span>{meta}</span>
			</span>
			{moreCount > 0 && (
				<span class="bubble-tile-more" aria-hidden="true">
					{t("attachment.moreCount", { count: moreCount })}
				</span>
			)}
		</button>
	);
}

function ImageTile({ attachment, onOpen, moreCount = 0, onForeign }) {
	const [foreign, setForeign] = useState(false);
	useEffect(() => {
		if (foreign) onForeign?.(attachment);
	}, [foreign]);
	if (foreign) return null;
	return (
		<div class="bubble-tile bubble-tile--image">
			<ImageAttachment attachment={attachment} onOpen={onOpen} reserve={false} onForeign={() => setForeign(true)} />
			{moreCount > 0 && (
				<span class="bubble-tile-more" aria-hidden="true">
					{t("attachment.moreCount", { count: moreCount })}
				</span>
			)}
		</div>
	);
}

function Tile({ attachment, onOpen, moreCount = 0, onForeign }) {
	if (attachment.type === "video") return <VideoTile attachment={attachment} onOpen={onOpen} moreCount={moreCount} onForeign={onForeign} />;
	return <ImageTile attachment={attachment} onOpen={onOpen} moreCount={moreCount} onForeign={onForeign} />;
}

function MediaCluster({ layout, visual, onOpen, onForeign }) {
	if (!visual.length) return null;
	const usedLayout = layout || "single";

	if (usedLayout === "hero") {
		const rest = visual.slice(1, 5);
		const overflow = Math.max(0, visual.length - 1 - rest.length);
		return (
			<div class="bubble-media bubble-media--hero">
				<Tile attachment={visual[0]} onOpen={onOpen} onForeign={onForeign} />
				{rest.length > 0 && (
					<div class="bubble-media-strip">
						{rest.map((a, i) => (
							<Tile key={i} attachment={a} onOpen={onOpen} onForeign={onForeign} moreCount={i === rest.length - 1 ? overflow : 0} />
						))}
					</div>
				)}
			</div>
		);
	}

	if (usedLayout === "stack") {
		return (
			<div class="bubble-media bubble-media--stack">
				{visual.map((a, i) => (
					<Tile key={i} attachment={a} onOpen={onOpen} onForeign={onForeign} />
				))}
			</div>
		);
	}

	const cap = visibleCap(usedLayout);
	const shown = Number.isFinite(cap) ? visual.slice(0, cap) : visual;
	const overflow = Math.max(0, visual.length - shown.length);
	return (
		<div class={`bubble-media bubble-media--${usedLayout}`} {...(usedLayout === "single" ? mediaRatioProps(shown[0]) : {})}>
			{shown.map((a, i) => (
				<Tile key={i} attachment={a} onOpen={onOpen} onForeign={onForeign} moreCount={i === shown.length - 1 ? overflow : 0} />
			))}
		</div>
	);
}

function FileChip({ attachment, onOpen }) {
	return (
		<button
			type="button"
			class="bubble-filechip"
			onClick={(e) => onOpen && openWithOrigin(e, attachment, onOpen)}
			aria-label={t("attachment.openAria", { name: truncateFileName(attachment.name) })}
		>
			<span class="bubble-filechip-ico">
				<FileKindIcon mime={attachment.mime} />
			</span>
			<span class="bubble-filechip-text">
				<b>{attachment.name}</b>
				<small>{formatFileSize(attachment.size)}</small>
			</span>
		</button>
	);
}

function AudioChip({ attachment, onOpen }) {
	return (
		<button
			type="button"
			class="bubble-audiochip"
			onClick={(e) => onOpen && openWithOrigin(e, attachment, onOpen)}
			aria-label={t("attachment.openAudioAria", { name: truncateFileName(attachment.name) })}
		>
			<span class="bubble-filechip-ico">
				<FileKindIcon mime={attachment.mime} />
			</span>
			<span class="wave" aria-hidden="true">
				{AUDIO_WAVE_HEIGHTS.map((h, i) => (
					<i key={i} style={{ height: `${h}px` }} />
				))}
			</span>
			<small>{formatFileSize(attachment.size)}</small>
		</button>
	);
}

export function BubbleFileChips({ plan, onOpen }) {
	if (!plan || (plan.files.length === 0 && plan.audios.length === 0)) return null;
	return (
		<div class="bubble-chips">
			{plan.files.map((a, i) => (
				<FileChip key={`f-${i}`} attachment={a} onOpen={onOpen} />
			))}
			{plan.audios.map((a, i) => (
				<AudioChip key={`a-${i}`} attachment={a} onOpen={onOpen} />
			))}
		</div>
	);
}

function noteKind(attachment) {
	return attachment?.type === "video" ? "video" : "image";
}

export function ForeignNoteStack({ attachments }) {
	if (!attachments?.length) return null;
	return (
		<div class="message-bubble-note">
			{attachments.map((attachment, i) => (
				<ForeignFileNote key={attachment.manifestDigest || i} kind={noteKind(attachment)} />
			))}
		</div>
	);
}

// NAY-160. Чужой файл не занимает клетку альбома: столбик замечаний отдельно,
// доступные плитки остаются в сетке. Раскладка пересчитывается только когда
// часть группы уже вынесена, чтобы пустая колонка не держала duo/trio.
// NAY-164. Если плитки ещё есть, замечания не рисуются здесь: пузырь сообщения
// ставит их отдельным информационным пузырём, чтобы строка не читалась как подпись альбома.
export default function BubbleAttachmentCluster({ plan, onOpen, onNoteOnly, besideNotes = false, onBeside }) {
	const visual = plan?.visual ?? [];
	const visualKey = visual.map((a) => a.manifestDigest || "").join("|");
	const [extra, setExtra] = useState({ key: "", digests: new Set() });
	const discovered = extra.key === visualKey ? extra.digests : new Set();

	function markForeign(attachment) {
		const digest = attachment?.manifestDigest;
		if (!digest) return;
		setExtra((prev) => {
			const base = prev.key === visualKey ? prev.digests : new Set();
			if (base.has(digest)) return prev.key === visualKey ? prev : { key: visualKey, digests: base };
			const next = new Set(base);
			next.add(digest);
			return { key: visualKey, digests: next };
		});
	}

	const foreign = [];
	const available = [];
	visual.forEach((attachment) => {
		if (knownForeignAttachment(attachment) || (attachment.manifestDigest && discovered.has(attachment.manifestDigest))) foreign.push(attachment);
		else available.push(attachment);
	});
	const noteOnly = visual.length > 0 && available.length === 0;
	const onNoteOnlyRef = useRef(onNoteOnly);
	onNoteOnlyRef.current = onNoteOnly;
	const onBesideRef = useRef(onBeside);
	onBesideRef.current = onBeside;
	// Рядом, а не внутри альбома, только пока в пузыре остаются открывающиеся плитки.
	const placeBeside = besideNotes && foreign.length > 0 && available.length > 0;
	const besideKey = placeBeside ? foreign.map((attachment) => attachment.manifestDigest || "").join("|") : "";
	const besideListRef = useRef(foreign);
	besideListRef.current = placeBeside ? foreign : [];

	useEffect(() => {
		onNoteOnlyRef.current?.(noteOnly);
	}, [noteOnly, visualKey]);

	useLayoutEffect(() => {
		onBesideRef.current?.(besideKey ? besideListRef.current : []);
	}, [besideKey]);

	if (!visual.length) return null;
	const layout = foreign.length === 0 ? plan.layout || inferLayout(available.length) : inferLayout(available.length);
	return (
		<>
			{available.length > 0 && <MediaCluster layout={layout} visual={available} onOpen={onOpen} onForeign={markForeign} />}
			{foreign.length > 0 && !placeBeside && <ForeignNoteStack attachments={foreign} />}
		</>
	);
}
