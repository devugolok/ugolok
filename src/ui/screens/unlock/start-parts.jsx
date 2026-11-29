// Общие части стартового экрана: рамка шага (шапка, «Назад», шаги, карточка), индикатор шагов,
// подвал со строкой о проекте. Свет из угла — класс auth-layout--light (screens/start.css).
import { Fragment } from "preact";
import { t } from "../../signals/i18n.js";
import { APP_VERSION } from "../../../config.js";
import IconArrowLeft from "../../icons/arrow-left.jsx";
import { lightClass } from "./start-light.js";

export function Stepper({ steps, current }) {
	return (
		<ol class="steps" aria-label={t("unlock.start.steps.label")}>
			{steps.map((key, i) => {
				const state = i < current ? "done" : i === current ? "on" : "";
				return (
					<Fragment key={key}>
						{i > 0 && <li class="steps__sep" aria-hidden="true" />}
						<li class={state ? `steps__item steps__item--${state}` : "steps__item"} aria-current={state === "on" ? "step" : undefined}>
							<span class="steps__n" aria-hidden="true">
								{state === "done" ? "✓" : i + 1}
							</span>
							{t(`unlock.start.steps.${key}`)}
							{state === "done" && <span class="visually-hidden"> — {t("unlock.start.steps.done")}</span>}
						</li>
					</Fragment>
				);
			})}
		</ol>
	);
}

export function SiteFooter({ status = null }) {
	return (
		<footer class="site-footer t-hint">
			{status}
			<p>{t("unlock.main.footer.tagline", { appName: t("app.name") })}</p>
			<p class="t-hint">v{APP_VERSION}</p>
		</footer>
	);
}

// Шаг входа/создания: шапка, «← Назад», индикатор, карточка с заголовком и подводкой.
export function StepFrame({ header, steps, current, onBack, title, lead, children }) {
	return (
		<div class={`screen auth-layout ${lightClass()}`}>
			{header}
			<main class="main start-dust">
				<div class="unlock-home start-col stack" style={{ "--gap": "var(--space-m)" }}>
					{onBack && (
						<button type="button" class="btn btn--quiet start-back" onClick={onBack}>
							<IconArrowLeft aria-hidden="true" /> {t("common.back")}
						</button>
					)}
					{steps && <Stepper steps={steps} current={current} />}
					<section class="card unlock-card stack" style={{ "--gap": "var(--space-m)" }}>
						<div class="unlock-card-header stack" style={{ "--gap": "var(--space-3xs)" }}>
							<h1 class="start-step-title">{title}</h1>
							{lead && <p class="t-hint">{lead}</p>}
						</div>
						{children}
					</section>
				</div>
			</main>
			<SiteFooter />
		</div>
	);
}

export function ErrorLine({ error }) {
	return error ? (
		<p role="alert" class="start-error">
			{error}
		</p>
	) : null;
}
