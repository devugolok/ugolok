import IconQuickRoomPeople from "../../icons/quick-room-people.jsx";
import IconPerson from "../../icons/person.jsx";
import IconKey from "../../icons/key.jsx";
import IconFormatLink from "../../icons/format-link.jsx";
import { t } from "../../signals/i18n.js";

// Часть экрана Quick Connect (см. index.jsx) — вынесено при разбиении quick.jsx на папку, без изменения поведения.

// Экран входа: «Начать разговор» + «Дополнительно», вставить ссылку, войти по паролю.
export default function EntryForm({ entryTab, switchEntry, nick, setNick, error, busy, roomName, setRoomName, roomPassword, setRoomPassword, openMode, setOpenMode, inviteInput, setInviteInput, joinPwName, setJoinPwName, joinPwPassword, setJoinPwPassword, onCreate, onJoinLink, onJoinPassword }) {
	const nickField = (
		<div class="form-group">
			<label for="quick-nick">{t("quick.entry.nickLabel")}</label>
			<div class="field-icon">
				<IconPerson class="icon field-icon__ico" aria-hidden="true" />
				<input class="field-icon__input" id="quick-nick" type="text" value={nick} onInput={(e) => setNick(e.currentTarget.value)} placeholder={t("quick.anonymousNick")} />
			</div>
		</div>
	);
	const errorLine = error && (
		<p role="alert" style={{ color: "var(--bad)" }}>
			{error}
		</p>
	);

	// К3/К4 — вместо трёх вкладок, выбор между которыми новичок сделать не
	// может: одно действие "Начать разговор", всё остальное — под
	// "Дополнительно" и двумя тихими ссылками внизу.
	return (
		<div class="quick-entry stack" style={{ "--gap": "var(--space-m)" }}>
			{/* Живой фидбек пользователя — кнопка "Назад" (onExit) здесь была
			    дублем: RoomsOverlay (rooms-overlay.jsx) уже оборачивает ВЕСЬ
			    Quick (и этот экран входа, и комнату) собственной явной кнопкой
			    закрытия (.rooms-overlay-close) — второй выход рядом с
			    заголовком больше не нужен. */}
			<header class="quick-entry__head">
				<h2>{t("quick.entry.title")}</h2>
			</header>

			{entryTab === "create" && (
				<>
					<p class="hero-lead">{t("quick.entry.lead")}</p>
					<form class="quick-invite-card stack box" style={{ "--gap": "var(--space-m)", "--pad": "var(--space-l)" }} onSubmit={onCreate}>
						{nickField}
						{errorLine}
						<button type="submit" class="btn btn--primary btn--lg btn-block" disabled={busy} aria-busy={busy ? "true" : undefined}>
							{t("quick.entry.startButton")}
						</button>
						<details class="quick-advanced">
							<summary>{t("quick.entry.advancedSummary")}</summary>
							<div class="stack" style={{ "--gap": "var(--space-s)" }}>
								<div class="form-group">
									<label for="quick-create-name">{t("quick.entry.nameOptionalLabel")}</label>
									<div class="field-icon">
										<IconQuickRoomPeople class="icon field-icon__ico" aria-hidden="true" />
										<input class="field-icon__input"
											id="quick-create-name"
											type="text"
											value={roomName}
											placeholder={t("quick.entry.defaultRoomName")}
											onInput={(e) => setRoomName(e.currentTarget.value)}
										/>
									</div>
								</div>
								<div class="form-group">
									<label for="quick-create-password">{t("quick.entry.passwordOptionalLabel")}</label>
									<div class="field-icon">
										<IconKey class="icon field-icon__ico" aria-hidden="true" />
										<input class="field-icon__input" id="quick-create-password" type="text" value={roomPassword} onInput={(e) => setRoomPassword(e.currentTarget.value)} />
									</div>
								</div>
								<label class="switch-row">
									<span>{t("quick.entry.openModeLabel")}</span>
									<input type="checkbox" class="toggle" checked={openMode} onChange={(e) => setOpenMode(e.currentTarget.checked)} />
								</label>
								<p class="auth-widget-subtitle">{openMode ? t("quick.entry.openModeHintOn") : t("quick.entry.openModeHintOff")}</p>
							</div>
						</details>
					</form>
					<div class="quick-entry-alt row" style={{ "--gap": "var(--space-xs) var(--space-m)" }}>
						<button type="button" class="btn btn--quiet" onClick={() => switchEntry("join-link")}>
							{t("quick.entry.pasteLinkAction")}
						</button>
						<button type="button" class="btn btn--quiet" onClick={() => switchEntry("join-password")}>
							{t("quick.entry.havePasswordAction")}
						</button>
					</div>
				</>
			)}

			{entryTab === "join-link" && (
				<form class="quick-invite-card stack box" style={{ "--gap": "var(--space-m)", "--pad": "var(--space-l)" }} onSubmit={onJoinLink}>
					<div class="form-group">
						<label for="quick-join-link">{t("quick.entry.linkLabel")}</label>
						<div class="field-icon">
							<IconFormatLink class="icon field-icon__ico" aria-hidden="true" />
							<input class="field-icon__input" id="quick-join-link" type="text" required value={inviteInput} onInput={(e) => setInviteInput(e.currentTarget.value)} />
						</div>
					</div>
					{nickField}
					{errorLine}
					<button type="submit" class="btn btn--primary btn--lg btn-block" disabled={busy} aria-busy={busy ? "true" : undefined}>
						{t("quick.entry.joinButton")}
					</button>
				</form>
			)}

			{entryTab === "join-password" && (
				<form class="quick-invite-card stack box" style={{ "--gap": "var(--space-m)", "--pad": "var(--space-l)" }} onSubmit={onJoinPassword}>
					<div class="form-group">
						<label for="quick-joinpw-name">{t("quick.entry.nameLabel")}</label>
						<div class="field-icon">
							<IconQuickRoomPeople class="icon field-icon__ico" aria-hidden="true" />
							<input class="field-icon__input" id="quick-joinpw-name" type="text" required value={joinPwName} onInput={(e) => setJoinPwName(e.currentTarget.value)} />
						</div>
					</div>
					<div class="form-group">
						<label for="quick-joinpw-password">{t("quick.entry.passwordLabel")}</label>
						<div class="field-icon">
							<IconKey class="icon field-icon__ico" aria-hidden="true" />
							<input class="field-icon__input" id="quick-joinpw-password" type="text" required value={joinPwPassword} onInput={(e) => setJoinPwPassword(e.currentTarget.value)} />
						</div>
					</div>
					{nickField}
					{errorLine}
					<button type="submit" class="btn btn--primary btn--lg btn-block" disabled={busy} aria-busy={busy ? "true" : undefined}>
						{t("quick.entry.joinButton")}
					</button>
				</form>
			)}

			{entryTab !== "create" && (
				<button type="button" class="btn btn--quiet self-start" onClick={() => switchEntry("create")}>
					{t("quick.entry.backToStart")}
				</button>
			)}

			<p class="auth-widget-subtitle">{t("quick.entry.anonymityNotice")}</p>
		</div>
	);
}
