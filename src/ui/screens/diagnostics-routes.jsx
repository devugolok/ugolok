// «Диагностика» → «Связь»: запасные адреса relay (config.json → relayCandidates).
// Показывает, через какой адрес идёт соединение (основной / запасной), состояние каждого адреса и
// две кнопки: «Проверить все адреса» (разовые пробы) и «Забыть запомненные адреса» (сброс памяти
// выбора). Если у relay нет запасных адресов, блок не рисуется вовсе.
import { t } from "../signals/i18n.js";

function hostOf(url) {
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
}

function stateLabel(state) {
	return t(`diagnostics.routes.state.${state === "active" || state === "ok" || state === "cooldown" || state === "failed" ? state : "unknown"}`);
}

function viaLabel(route) {
	const current = route.candidates.find((c) => c.current);
	if (!current) return t("diagnostics.routes.notConnected");
	return current.primary ? t("diagnostics.routes.viaPrimary") : t("diagnostics.routes.viaBackup");
}

// Строки для «Скопировать отчёт»: без секретов, только адреса и состояния.
export function routeReportLines(route) {
	return [
		`relay ${route.canonical}: via ${route.via || "-"}`,
		...route.candidates.map((c) => `  ${c.primary ? "main" : "backup"} ${c.url} — ${c.state}${c.fails ? ` (fails ${c.fails})` : ""}${c.lastReason ? ` ${c.lastReason}` : ""}`),
	];
}

export function RelayRoutes({ state }) {
	const { routes, checking, results, checkAll, forget } = state;
	if (!routes || routes.length === 0) return null;
	return (
		<div class="stack" style={{ "--gap": "var(--space-xs)" }}>
			<p class="set-row__text">{t("diagnostics.routes.title")}</p>
			<p class="panel__hint t-hint">{t("diagnostics.routes.hint")}</p>
			{routes.map((route) => (
				<div key={route.canonical} class="stack" style={{ "--gap": "var(--space-2xs)" }}>
					<p class="set-row__text set-row__text--inline" role="status">
						<span class={`dot dot--${route.candidates.some((c) => c.current) ? (route.onBackup ? "warn" : "good") : "warn"}`} aria-hidden="true" />
						<span>
							{hostOf(route.canonical)}: {viaLabel(route)}
						</span>
					</p>
					<table class="set-table">
						<tbody>
							{route.candidates.map((c) => (
								<tr key={c.url}>
									<td class="set-table__name">
										<span class={`dot dot--${c.state === "active" || c.state === "ok" ? "good" : c.state === "unknown" ? "muted" : "warn"}`} aria-hidden="true" />
										<span class="set-table__text" title={c.url}>
											{hostOf(c.url)} ({c.primary ? t("diagnostics.routes.primary") : t("diagnostics.routes.backup")})
										</span>
									</td>
									<td class="set-table__value">{results[c.url] ? (results[c.url] === "ok" ? stateLabel("ok") : t("diagnostics.routes.noReply")) : stateLabel(c.state)}</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			))}
			<div class="row" style={{ "--gap": "var(--space-s)" }}>
				<button type="button" class="btn btn--info rigid" disabled={checking} onClick={checkAll}>
					{checking ? t("diagnostics.probing") : t("diagnostics.routes.checkAll")}
				</button>
				<button type="button" class="btn rigid" onClick={forget}>
					{t("diagnostics.routes.resetMemory")}
				</button>
			</div>
		</div>
	);
}
