import IconMicrophone from "../../icons/microphone.jsx";
import IconMicrophoneSlash from "../../icons/microphone-slash.jsx";
import { t } from "../../signals/i18n.js";
import { peerVoiceView } from "../../../domain/rooms/adapters/mesh-supervisor.js";
import { avatarTone, initialOf } from "./helpers.js";

// Часть экрана Quick Connect (см. index.jsx) — вынесено при разбиении quick.jsx на папку, без изменения поведения.

// Ряд участников комнаты: аватар, микрофон, состояние голосового ребра.
export default function RoomPeople({ people, edgeStates, selfPubkey, voiceActive, micOn, onRetry }) {
	return (
		<section class="quick-room__people rigid" aria-label={t("quick.room.participantsAriaLabel")}>
			<div class="quick-col">
				<ul role="list" class="quick-people reel" style={{ "--gap": "var(--space-l)", "--align": "start" }}>
					{people.map((p) => {
						// Этап 6 — ROOMS-SPEC §7 "у пары взаимная тишина с пометкой": только
						// ЯВНЫЙ отказ ребра (ENDED/RECONNECTING), не переходные состояния
						// установки — те не диагностика, а нормальные первые секунды.
						const edge = edgeStates.find((e) => e.peer === p.pubkey);
						const isSelf = p.pubkey === selfPubkey;
						const showVoiceStatus = voiceActive && p.inVoice && !isSelf;
						// Таблица PEER_VOICE_VIEW (mesh-supervisor.js): opening — «подключаемся…»; broken/recovering —
						// тоже, а после BROKEN_BANNER_AFTER_ATTEMPTS попыток — «вас не слышно» и «повторить».
						const view = showVoiceStatus ? peerVoiceView(edge) : "quiet";
						const giveUp = view === "lost";
						const connecting = view === "connecting";
						const nick = p.nick || t("quick.anonymousNick");
						const state = giveUp ? " is-lost" : connecting ? " is-connecting" : "";
						return (
							<li key={p.pubkey} class={`quick-person stack rigid${state}`} data-pubkey={p.pubkey} style={{ "--gap": "var(--space-3xs)", "--align": "center" }}>
								<span class="quick-ava quick-person__ava" data-tone={avatarTone(p.pubkey)} aria-hidden="true">
									<span class="quick-ava__letter">{initialOf(nick)}</span>
									{p.inVoice && (
										<span class={isSelf && !micOn ? "quick-person__mic quick-person__mic--off" : "quick-person__mic"}>
											{isSelf && !micOn ? <IconMicrophoneSlash class="icon" /> : <IconMicrophone class="icon" />}
										</span>
									)}
								</span>
								<span class="quick-person__name truncate">
									{isSelf ? t("quick.room.selfName") : nick}
									{p.inVoice && <span class="visually-hidden">, {t("quick.room.inVoiceMarker")}</span>}
								</span>
								{connecting && <small class="t-meta">{t("quick.room.edgeOpeningHint")}</small>}
								{giveUp && (
									<>
										<small class="t-meta quick-person__status--lost" role="alert">
											{t("quick.room.edgeBrokenHint")}
										</small>
										<button type="button" class="btn btn--quiet quick-person__retry" onClick={() => onRetry(p.pubkey)}>
											{t("quick.room.edgeRetryButton")}
										</button>
									</>
								)}
							</li>
						);
					})}
				</ul>
			</div>
		</section>
	);
}
