// «Отправляю читателям общей папки…» — новый файл в общей папке ещё уходит читателям (копия под ключом
// доли заливается на сервер). Выбор пользователя после живого прогона 0.0.27: раньше владелец не знал,
// что читатель увидит файл не сразу. Читает сигнал shareSending (signals/files.js), сама ничего не делает.
import { shareSending } from "../../signals/files.js";
import { t } from "../../signals/i18n.js";

export default function ShareSendingStatus() {
	const s = shareSending.value;
	if (!s) return null;
	return (
		<div class="stack" style={{ "--gap": "var(--space-3xs)" }} role="status" aria-live="polite">
			<p class="t-hint">{t("files.shareSending", { name: s.name, percent: s.percent })}</p>
			<div class="upload-progress-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={s.percent} aria-label={t("files.shareSending", { name: s.name, percent: s.percent })}>
				<div class="upload-progress-bar__fill" style={{ inlineSize: `${s.percent}%` }} />
			</div>
		</div>
	);
}
