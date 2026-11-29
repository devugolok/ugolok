import { useEffect } from "preact/hooks";
import { t } from "../signals/i18n.js";
import { serviceHealth, acquireServiceHealth } from "../signals/service-health.js";
import { useEndpointRoutes } from "../signals/diagnostics.js";

// Пользователь (item 8) — низ панели опустел после переезда "Добавить
// контакт"/"Быстрая связь" (см. nav-groups.jsx): вместо пустоты — компактная
// сводка живой скорости соединения с теми же тремя сервисами, что уже
// проверяет виджет на экране входа (connection-endpoints.jsx). Сами пробы —
// у общего владельца (signals/service-health.js): панель только показывает
// сигнал serviceHealth. Панель тоже «берёт» проверки (счётчик владельцев) —
// это не запускает вторых проб, а лишь гарантирует их, пока панель видна.
function valueLabel(state) {
	if (state.status === "checking") return t("unlock.main.connection.statusChecking");
	if (state.status === "bad") return t("shell.serviceUnavailable");
	if (!Number.isFinite(state.ms)) return t("unlock.main.connection.statusOk");
	return t("unlock.main.connection.latency", { ms: state.ms });
}

export default function ServicesStatusPanel() {
	useEffect(() => acquireServiceHealth(), []);
	const { relay, blossom, turn } = serviceHealth.value;
	// Тихая пометка, когда relay держится на запасном адресе: «ок», но не через основной.
	const { onBackup } = useEndpointRoutes({ poll: false });

	return (
		<dl class="services-status">
			<dt>{t("unlock.main.connection.relayLabel")}</dt>
			<dd class={`services-status-value services-status-value--${relay.status}`}>
				{valueLabel(relay)}
				{onBackup && relay.status !== "bad" ? <span class="services-status-note"> · {t("unlock.main.connection.viaBackup")}</span> : null}
			</dd>
			<dt>{t("unlock.main.connection.blossomLabel")}</dt>
			<dd class={`services-status-value services-status-value--${blossom.status}`}>{valueLabel(blossom)}</dd>
			<dt>{t("unlock.main.connection.turnLabel")}</dt>
			<dd class={`services-status-value services-status-value--${turn.status}`}>{valueLabel(turn)}</dd>
		</dl>
	);
}
