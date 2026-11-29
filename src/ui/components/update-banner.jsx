import { updateAvailable, updateState } from "../signals/app-update.js";
import { t } from "../signals/i18n.js";
import { sizeLabel } from "../size-label.js";
import { updatePercent, buildLabel, shouldShowUpdateBanner } from "../../domain/app-update.js";
import { APP_VERSION, BUILD_HASH } from "../../config.js";

// Плашка обновления: какая версия сейчас и какая придёт, ход скачивания (полоса, проценты, МБ) и в
// конце «Перезапустить». Перезагрузку сама не делает: она сбрасывает ключи из памяти (нужно снова
// ввести пароль), поэтому решает человек — и об этом сказано заранее.
// Та же сборка, что уже запущена (0.0.27 → 0.0.27), — не обновление: плашки нет (domain/app-update.js).
// Плашка — полоса в потоке над .app-layout (как .call-bar), а не fixed-оверлей: раньше она висела
// снизу поверх поля ввода и строки записи голосового («Запись…», «Стоп», «Отмена»).
export default function UpdateBanner() {
	const state = updateState.value;
	if (!shouldShowUpdateBanner(state, updateAvailable.value, APP_VERSION, BUILD_HASH)) return null;
	const downloading = state.phase === "downloading";

	const percent = updatePercent(state);
	const from = buildLabel(APP_VERSION, BUILD_HASH);
	const to = buildLabel(state.newVersion, state.newHash);
	const showBar = downloading;
	const bytesKnown = state.total > 0;

	return (
		<div class="update-banner" role="region" aria-label={t("update.regionAria")} aria-live="polite">
			<div class="row" style={{ "--gap": "var(--space-2xs) var(--space-s)", "--align": "center" }}>
				<div class="stack grow" style={{ "--gap": "var(--space-3xs)" }}>
					<p class="t-label">{downloading ? t("update.downloading") : t("update.ready")}</p>
					{to && <p class="t-hint">{t("update.versions", { from: from || t("update.versionUnknown"), to })}</p>}
					{showBar && (
						<>
							<span
								class={`media-progress__bar${percent === null ? " is-indeterminate" : ""}`}
								role="progressbar"
								aria-valuemin={0}
								aria-valuemax={100}
								aria-valuenow={percent ?? undefined}
								aria-label={t("update.downloading")}
							>
								<span class="media-progress__fill" style={percent !== null ? { inlineSize: `${percent}%` } : undefined} />
							</span>
							<span class="t-hint">
								{percent !== null ? `${percent}%` : t("update.preparing")}
								{bytesKnown ? ` · ${t("attachment.progress.of", { done: sizeLabel(state.loaded), total: sizeLabel(state.total) })}` : ""}
							</span>
						</>
					)}
					{!downloading && <p class="t-hint">{t("update.hint")}</p>}
				</div>
				{!downloading && (
					<button type="button" class="btn btn--info" onClick={() => location.reload()}>
						{t("update.reload")}
					</button>
				)}
			</div>
		</div>
	);
}
