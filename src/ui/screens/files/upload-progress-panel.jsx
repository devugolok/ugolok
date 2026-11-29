// Панель загрузки файлов на экране «Файлы»: строка на файл (имя, стадия, полоса / готово / ошибка)
// и «Отменить». Вынесена из screens/files/index.jsx, чтобы проверять её UI-тестом.
// files: [{ name, percent, status: "active"|"done"|"error", stage? }]
import IconCheck from "../../icons/check.jsx";
import IconCross from "../../icons/cross.jsx";
import { t } from "../../signals/i18n.js";

// Строка файла, пока загрузка ждёт повтора после обрыва связи.
export function uploadWaitingLabel(st) {
	if (st.offline) return t("files.uploadWaitingNetwork");
	return t("files.uploadRetrying", { s: Math.max(1, Math.round((st.delayMs ?? 0) / 1000)), n: st.retries, max: st.maxRetries });
}

export default function UploadProgressPanel({ files, onCancel }) {
	return (
		<div class="upload-progress-panel stack" style={{ "--gap": "var(--space-s)" }} role="status">
			<table class="upload-progress-table">
				<tbody>
					{files.map((f, i) => (
						<tr key={i}>
							<td class="upload-progress-table__name">
								{f.name}
								{f.status === "active" && f.stage && (
									<span class="upload-progress-table__stage" style={{ display: "block", color: "var(--muted)" }}>
										{f.stage}
									</span>
								)}
							</td>
							<td class="upload-progress-table__bar">
								{f.status === "done" ? (
									<IconCheck class="icon upload-progress-table__done" aria-hidden="true" />
								) : f.status === "error" ? (
									<IconCross class="icon upload-progress-table__error" aria-hidden="true" />
								) : (
									<div class="upload-progress-bar">
										<div class="upload-progress-bar__fill" style={{ inlineSize: `${f.percent}%` }} />
									</div>
								)}
							</td>
						</tr>
					))}
				</tbody>
			</table>
			<button type="button" class="btn btn--secondary" onClick={onCancel}>
				{t("common.undo")}
			</button>
		</div>
	);
}
