import IconMicrophone from "../../icons/microphone.jsx";
import IconMicrophoneSlash from "../../icons/microphone-slash.jsx";
import IconPhoneHangup from "../../icons/phone-hangup.jsx";
import { t } from "../../signals/i18n.js";

// Часть экрана Quick Connect (см. index.jsx) — вынесено при разбиении quick.jsx на папку, без изменения поведения.

// Кнопки голоса в доке: войти / микрофон / выйти из голоса.
export default function VoiceControls({ voiceActive, micOn, voiceBusy, voiceFree, onToggleMic, onLeaveVoice, onJoinVoice }) {
	return (
		<div class="quick-voice bar rigid" style={{ "--gap": "var(--space-xs)", "--align": "stretch" }}>
			{voiceActive ? (
				<>
					<button
						type="button"
						class="btn btn--secondary quick-voice__btn"
						aria-pressed={String(micOn)}
						onClick={onToggleMic}
					>
						{micOn ? <IconMicrophone class="icon rigid" aria-hidden="true" /> : <IconMicrophoneSlash class="icon rigid" aria-hidden="true" />}
						{micOn ? t("quick.room.micButton") : t("quick.room.micOffButton")}
						{micOn && (
							<span class="quick-mic-bars rigid" data-mic-level aria-hidden="true">
								<i />
								<i />
								<i />
								<i />
							</span>
						)}
					</button>
					<button type="button" class="btn btn--secondary quick-voice__btn" onClick={onLeaveVoice}>
						<IconPhoneHangup class="icon rigid" aria-hidden="true" />
						{t("quick.room.leaveVoiceButton")}
					</button>
				</>
			) : (
				<button
					type="button"
					class="btn btn--secondary quick-voice__btn"
					aria-busy={voiceBusy ? "true" : undefined}
					disabled={!voiceBusy && voiceFree <= 0}
					onClick={voiceBusy ? undefined : onJoinVoice}
				>
					<IconMicrophone class="icon rigid" aria-hidden="true" />
					{voiceBusy ? t("quick.room.joiningVoice") : voiceFree <= 0 ? t("quick.room.voiceNoSlots") : t("quick.room.joinVoiceButton")}
				</button>
			)}
		</div>
	);
}
