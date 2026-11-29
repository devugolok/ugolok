// Вкладка «Журнал состояний» экрана диагностики (выбор пользователя 2026-10-21, вариант C):
// общая лента переходов всех автоматов — новые сверху, местное время, простые объяснения,
// фильтр по автомату. Слабость варианта (текущее состояние видно хуже) закрывает шапка
// «Сейчас» над лентой. Сеть не трогает: читает только журнал в памяти и состояние автоматов.
import { useState, useEffect } from "preact/hooks";
import { getStateJournal, subscribeStateJournal, JOURNAL_SOURCES } from "../../core/diag/state-journal.js";
import { getTransportMachines, transportStatus } from "../signals/transport.js";
import { t, tPlural } from "../signals/i18n.js";
import { entryTitle, explain, stateLabel, stateTone, serviceName, sourceLabel, currentState, filterEntries, entryClock, zoneLabel } from "./diagnostics-journal-format.js";

// Подписка на журнал: снимается при закрытии вкладки (иначе закрытый экран перерисовывался бы
// при каждом переподключении реле).
export function useStateJournal() {
	const [entries, setEntries] = useState(getStateJournal);
	useEffect(() => {
		setEntries(getStateJournal());
		return subscribeStateJournal(() => setEntries(getStateJournal()));
	}, []);
	return entries;
}

function Dot({ tone }) {
	return <span class={`dot dot--${tone}`} aria-hidden="true" />;
}

function NowRow({ label, source, state }) {
	return (
		<>
			<dt>{label}</dt>
			<dd>
				<Dot tone={stateTone(source, state)} /> {stateLabel(source, state)}
			</dd>
		</>
	);
}

function NowPanel({ now, peerName }) {
	return (
		<section class="panel journal-now" aria-label={t("diagnostics.journal.now")}>
			<h2 class="panel__title">{t("diagnostics.journal.now")}</h2>
			<dl class="journal-now__list">
				<NowRow label={sourceLabel("status")} source="status" state={now.status} />
				<NowRow label={sourceLabel("relay")} source="relay" state={now.relay} />
				<NowRow label={sourceLabel("login")} source="login" state={now.login} />
				<NowRow label={sourceLabel("outbox")} source="outbox" state={now.outbox} />
				<dt>{sourceLabel("health")}</dt>
				<dd class="row" style={{ "--gap": "var(--space-3xs)" }}>
					{["relay", "blossom", "turn"].map((s) => (
						<span key={s} class="chip chip--outline" title={stateLabel("health", now.health[s])}>
							<Dot tone={stateTone("health", now.health[s])} />
							{serviceName(s)}
						</span>
					))}
				</dd>
				<dt>{sourceLabel("quick")}</dt>
				<dd class="row" style={{ "--gap": "var(--space-3xs)" }}>
					{now.peers.length === 0 ? (
						<span class="t-meta">{t("diagnostics.journal.noPeers")}</span>
					) : (
						<>
							<span class="t-meta">{tPlural("diagnostics.journal.peers", now.peers.length, { count: now.peers.length })}</span>
							{now.peers.map((p) => (
								<span key={p.peer} class="chip chip--outline" title={stateLabel("quick", p.state)}>
									<Dot tone={stateTone("quick", p.state)} />
									{peerName(p.peer)}
								</span>
							))}
						</>
					)}
				</dd>
			</dl>
		</section>
	);
}

export default function StateJournal({ peerName = (pk) => pk, footer = null, initialFilter = "all" }) {
	const entries = useStateJournal();
	const [filter, setFilter] = useState(JOURNAL_SOURCES.includes(initialFilter) ? initialFilter : "all");
	// Сводный статус — сигнал: шапка обновляется и без новой записи журнала.
	transportStatus.value;
	const now = currentState(getTransportMachines(), entries);
	const shown = filterEntries(entries, filter).slice().reverse();

	return (
		<div class="journal stack" style={{ "--gap": "var(--space-m)" }}>
			<NowPanel now={now} peerName={peerName} />

			<div class="stack" style={{ "--gap": "var(--space-2xs)" }}>
				<div class="row" role="group" aria-label={t("diagnostics.journal.filterAria")} style={{ "--gap": "var(--space-2xs)" }}>
					{["all", ...JOURNAL_SOURCES].map((id) => (
						<button key={id} type="button" class="chip chip--outline journal-filter" aria-pressed={filter === id} onClick={() => setFilter(id)}>
							{id === "all" ? t("diagnostics.journal.all") : sourceLabel(id)}
						</button>
					))}
				</div>
				<p class="t-meta">
					{tPlural("diagnostics.journal.entries", shown.length, { count: shown.length })} · {t("diagnostics.journal.zone", { zone: zoneLabel() })}
				</p>
			</div>

			{shown.length === 0 ? (
				<p class="panel__hint t-hint">{t("diagnostics.journal.empty")}</p>
			) : (
				<ol class="journal-feed" aria-label={t("diagnostics.tabs.journal")}>
					{shown.map((e) => {
						const why = explain(e);
						return (
							<li key={e.id} class="journal-entry">
								<time class="journal-entry__t" dateTime={new Date(e.at).toISOString()}>
									{entryClock(e.at)}
								</time>
								<Dot tone={stateTone(e.source, e.to)} />
								<span class="journal-entry__what">
									<strong>{entryTitle(e, peerName)}</strong>: {stateLabel(e.source, e.from)} → {stateLabel(e.source, e.to)}
								</span>
								{why && <span class="journal-entry__why t-meta">{why}</span>}
							</li>
						);
					})}
				</ol>
			)}
			{footer}
		</div>
	);
}
