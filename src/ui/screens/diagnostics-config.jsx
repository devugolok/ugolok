// «Диагностика» → «Конфигурация»: откуда взят config и в каком он состоянии (подписанный слой,
// docs/config.md). Если подписанный слой выключен (нет вшитых ключей — свой сервер, dev), блок не рисуется.
import { t } from "../signals/i18n.js";

const SOURCES = ["origin", "mirror", "cache", "seed", "flat"];
export const CLOCK_SKEW_HINT_MS = 10 * 60 * 1000;

function fmtDate(sec) {
	if (!Number.isFinite(sec)) return "—";
	try {
		return new Date(sec * 1000).toLocaleDateString();
	} catch {
		return "—";
	}
}

export function configStatusKey(meta) {
	if (meta.source === "flat") return "unsigned";
	if (meta.source === "none") return meta.status === "error" ? "error" : "none";
	if (meta.status === "error") return "error";
	return meta.status === "stale" ? "stale" : "ok";
}

export function configReportLines(meta) {
	if (!meta?.signed) return [];
	return [
		`config: mode ${meta.mode}, source ${meta.source}${meta.host ? ` ${meta.host}` : ""}, status ${meta.status}, seq ${meta.seq ?? "-"}, kid ${meta.kid ?? "-"}, expires ${Number.isFinite(meta.expiresAt) ? new Date(meta.expiresAt * 1000).toISOString() : "-"}`,
		...(meta.attempts ?? []).map((a) => `  ${a.host || "-"}: ${a.reason}`),
		...(Number.isFinite(meta.clockSkewMs) ? [`  clock skew ${Math.round(meta.clockSkewMs / 1000)} s`] : []),
	];
}

export function ConfigSource({ state }) {
	const { meta, refreshing, refresh } = state;
	if (!meta || !meta.signed) return null;
	const status = configStatusKey(meta);
	const source = SOURCES.includes(meta.source) ? meta.source : "none";
	const skewed = Number.isFinite(meta.clockSkewMs) && Math.abs(meta.clockSkewMs) > CLOCK_SKEW_HINT_MS;
	const hasDetails = Number.isFinite(meta.seq);
	return (
		<div class="stack" style={{ "--gap": "var(--space-xs)" }}>
			<p class="set-row__text">{t("diagnostics.config.title")}</p>
			<p class="panel__hint t-hint">{t("diagnostics.config.hint")}</p>
			<p class="set-row__text set-row__text--inline" role="status">
				<span class={`dot dot--${status === "ok" ? "good" : status === "none" ? "muted" : "warn"}`} aria-hidden="true" />
				<span>{t(`diagnostics.config.status.${status}`)}</span>
			</p>
			<table class="set-table">
				<tbody>
					<tr>
						<td class="set-table__name">{t("diagnostics.config.source.label")}</td>
						<td class="set-table__value">
							{t(`diagnostics.config.source.${source}`)}
							{source === "mirror" && meta.host ? ` (${meta.host})` : ""}
						</td>
					</tr>
					{hasDetails && (
						<>
							<tr>
								<td class="set-table__name">{t("diagnostics.config.version")}</td>
								<td class="set-table__value">{meta.seq}</td>
							</tr>
							<tr>
								<td class="set-table__name">{t("diagnostics.config.issued")}</td>
								<td class="set-table__value">{fmtDate(meta.issuedAt)}</td>
							</tr>
							<tr>
								<td class="set-table__name">{t("diagnostics.config.expires")}</td>
								<td class="set-table__value">{fmtDate(meta.expiresAt)}</td>
							</tr>
							<tr>
								<td class="set-table__name">{t("diagnostics.config.key")}</td>
								<td class="set-table__value">{meta.kid}</td>
							</tr>
						</>
					)}
				</tbody>
			</table>
			{skewed && <p class="panel__hint t-hint">{t("diagnostics.config.clockHint")}</p>}
			{meta.pendingRestart && <p class="panel__hint t-hint">{t("diagnostics.config.restartNote")}</p>}
			<div class="row" style={{ "--gap": "var(--space-s)" }}>
				<button type="button" class="btn btn--info rigid" disabled={refreshing} onClick={refresh}>
					{refreshing ? t("diagnostics.config.refreshing") : t("diagnostics.config.refresh")}
				</button>
			</div>
		</div>
	);
}
