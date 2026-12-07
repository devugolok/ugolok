import { useEffect, useState } from "preact/hooks";
import { acquireMediaUrl } from "../../media-gone.js";
import { t, errorMessage } from "../../signals/i18n.js";
import { uploadTarget } from "../../../domain/files/servers.js";
import { isFileOnAnotherServer } from "../../../domain/files/foreign-blob.js";
import MediaProgress from "./media-progress.jsx";


// Просмотрщик картинки внутри медиа-сессии (Этап D). Next/prev/закрытие/сворачивание
// и зум (щипок, колесо, двойной тап, кнопки — use-image-zoom.js) живут в общем chrome
// media-overlay.jsx; этот компонент — только сама картинка. imgRef получает <img>
// текущего слайда, чтобы зум мог писать в него transform.
// acquireMediaUrl — та же мемоизированная функция, что уже вызвал
// resourceOwner (ui/signals/media.js) — повторный вызов здесь НЕ повторяет
// сеть/регистрацию, просто дожидается готового handle (CONTRACTS.md "Этап D").
export default function ImageViewer({ mediaRef, onMeta, imgRef }) {
	// MEDIA-OVERLAY-UI.md, этап 3 — довесок: в ленте (media-overlay-track)
	// Preact ПЕРЕИСПОЛЬЗУЕТ этот же экземпляр компонента для соседнего слайда
	// на каждый next/prev (три позиции — три СТАБИЛЬНЫХ инстанса, без key).
	// Раньше url помечался digest'ом только КОСВЕННО — эффект сбрасывал его в
	// null и запрашивал заново, но между сменой mediaRef-пропа и срабатыванием
	// эффекта (после коммита рендера) был РЕНДЕР, где url ещё держал URL
	// СТАРОЙ картинки: на кадр показывалась чужая (предыдущая) картинка,
	// затем null ("Загрузка..."), затем верная — глазами читается как "свайп
	// откатился, потом снова проиграл анимацию" (живой фидбек пользователя).
	// Фикс — тот же приём, что isCurrentMeta в media-overlay.jsx: url хранится
	// ВМЕСТЕ со своим digest, рендер сверяет с текущим mediaRef.digest
	// СИНХРОННО, не дожидаясь эффекта.
	const [state, setState] = useState(null); // { digest, url } | null
	const [progress, setProgress] = useState({ phase: "loading", percent: null });
	const [error, setError] = useState("");
	const [foreign, setForeign] = useState(false);
	const [retryTick, setRetryTick] = useState(0);
	const url = state?.digest === mediaRef.digest ? state.url : null;

	useEffect(() => {
		let cancelled = false;
		setError("");
		setForeign(false);
		setProgress({ phase: "loading", percent: null });
		acquireMediaUrl(mediaRef, {
			serverUrl: uploadTarget(),
			// MEDIA-PERF-TZ-4.md §4 A.1 — цель растра оверлея = вьюпорт по большей
			// стороне (image-preview.js::overlayTargetWidth сам умножает на DPR и
			// применяет потолок 2560px). Читаем window ЗДЕСЬ (на момент открытия/
			// смены картинки), не в domain-слое — там нет DOM.
			rasterAdapters: {
				viewportLargerSidePx: typeof window !== "undefined" ? Math.max(window.innerWidth, window.innerHeight) : undefined,
			},
			onProgress: (p) => {
				if (!cancelled) setProgress(p);
			},
		})
			.then((handle) => {
				if (!cancelled) setState({ digest: mediaRef.digest, url: handle.url });
			})
			.catch((err) => {
				if (!cancelled) {
					setForeign(isFileOnAnotherServer(err));
					setError(errorMessage(err));
				}
			});
		return () => {
			cancelled = true;
		};
	}, [mediaRef.digest, retryTick]);

	if (error) {
		return (
			<p role="alert" class="stack" style={{ "--gap": "var(--space-2xs)", color: "#fff" }}>
				<span>{t("attachment.imageLoadError", { error })}</span>
				{!foreign && (
					<button type="button" class="btn btn--secondary" onClick={() => setRetryTick((n) => n + 1)}>
						{t("attachment.retry")}
					</button>
				)}
			</p>
		);
	}
	if (!url) {
		// Этап + полоса + МБ/скорость/остаток — цифры только из фактических байтов (media-progress.jsx).
		return <MediaProgress progress={progress} expectedBytes={mediaRef.size} dark />;
	}
	return (
		<img
			ref={imgRef}
			src={url}
			alt={mediaRef.name || ""}
			draggable={false}
			onLoad={(e) => onMeta?.({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })}
			style={{ maxWidth: "100%", maxHeight: "80vh", borderRadius: "var(--radius)", display: "block" }}
		/>
	);
}
