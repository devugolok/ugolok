import IconPerson from "../../icons/person.jsx";
import { t } from "../../signals/i18n.js";
import { encodeInvitePayload } from "../../../domain/rooms/room-invite.js";
import { currentVisitorPlatform } from "../../visitor-platform.js";
import { DESKTOP_PLATFORMS } from "./helpers.js";

// Часть экрана Quick Connect (см. index.jsx) — вынесено при разбиении quick.jsx на папку, без изменения поведения.

// К2 — вход по ссылке-приглашению: только имя и одна кнопка.
export default function InviteEntry({ invite, nick, setNick, error, busy, onSubmit, onNotNow }) {
	return (
		<div class="quick-entry stack" style={{ "--gap": "var(--space-m)" }}>
			<header class="quick-entry__head">
				<h2>{t("quick.inviteEntry.title")}</h2>
			</header>
			<p class="hero-lead">{invite.name ? t("quick.inviteEntry.leadNamed", { name: invite.name }) : t("quick.inviteEntry.lead")}</p>

			<form class="quick-invite-card stack box" style={{ "--gap": "var(--space-m)", "--pad": "var(--space-l)" }} onSubmit={onSubmit}>
				<div class="form-group">
					<label for="quick-invite-nick">{t("quick.entry.nickLabel")}</label>
					<div class="field-icon">
						<IconPerson class="icon field-icon__ico" aria-hidden="true" />
						<input class="field-icon__input" id="quick-invite-nick" type="text" value={nick} onInput={(e) => setNick(e.currentTarget.value)} placeholder={t("quick.anonymousNick")} />
					</div>
				</div>

				{error && (
					<p role="alert" style={{ color: "var(--bad)" }}>
						{error}
					</p>
				)}

				<button type="submit" class="btn btn--primary btn--lg btn-block" disabled={busy} aria-busy={busy ? "true" : undefined}>
					{busy ? t("quick.inviteEntry.joining") : t("quick.inviteEntry.joinButton")}
				</button>
			</form>

			{/* Компьютер: https-ссылку система приложению не отдаёт — если Уголок
			    установлен, его можно открыть своей схемой (ugolok://, плагин
			    deep-link в Tauri). Не установлен — браузер просто ничего не
			    сделает, разговор в браузере остаётся основным путём. */}
			{__TARGET__ === "web" && DESKTOP_PLATFORMS.includes(currentVisitorPlatform()) && (
				<a class="quick-open-in-app" href={`ugolok://r#${encodeInvitePayload(invite)}`}>
					{t("quick.inviteEntry.openInApp")}
				</a>
			)}

			<button
				type="button"
				class="btn btn--quiet self-start"
				onClick={onNotNow}
			>
				{t("quick.inviteEntry.notNow")}
			</button>
		</div>
	);
}
