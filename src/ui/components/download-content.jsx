import { useEffect, useState } from "preact/hooks";
import { t, currentLocale } from "../signals/i18n.js";
import { installPrompt } from "../signals/pwa-install.js";
import { sizeLabel } from "../size-label.js";
import { currentVisitorPlatform } from "../visitor-platform.js";
import IconDownload from "../icons/download.jsx";

// Экран «Скачать» (2026-10-10). Пакеты последнего релиза лежат на своём
// домене (/dl/, scripts/sync-downloads.sh), latest.json — их список с
// версией и размерами. Первой — карточка системы посетителя, остальные
// свёрнуты ниже. У каждой — 2–3 шага, как пройти предупреждение системы
// (сборки не подписаны платными сертификатами: SmartScreen, Gatekeeper,
// "неизвестные источники") — без этого человек, не разбирающийся в
// технике, на предупреждении и останавливается.
//
// Нет latest.json (свой сервер без пакетов, dev) — остаётся вариант "в
// браузере", он работает всегда.

const DOWNLOAD_BASE = "/dl/";

// Порядок "других систем" и какие файлы у каждой.
const PLATFORMS = [
	{ id: "android", files: ["android"], steps: 3 },
	{ id: "windows", files: ["windows"], steps: 3 },
	{ id: "macos", files: ["macos"], steps: 3 },
	{ id: "linux", files: ["linuxAppImage", "linuxDeb"], steps: 2 },
	{ id: "ios", files: [], steps: 3 },
	{ id: "web", files: [], steps: 2 },
];

function useLatestRelease() {
	const [state, setState] = useState({ status: "loading", release: null });
	useEffect(() => {
		let cancelled = false;
		fetch(DOWNLOAD_BASE + "latest.json", { cache: "no-cache" })
			.then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
			.then((release) => {
				if (cancelled) return;
				const ok = release && typeof release.version === "string" && release.files && typeof release.files === "object";
				setState(ok ? { status: "ready", release } : { status: "missing", release: null });
			})
			.catch(() => !cancelled && setState({ status: "missing", release: null }));
		return () => {
			cancelled = true;
		};
	}, []);
	return state;
}

function formatDate(iso) {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return "";
	return d.toLocaleDateString(currentLocale.value, { day: "numeric", month: "long", year: "numeric" });
}

function PlatformBody({ platform, release, primary = false }) {
	const prompt = installPrompt.value;
	const available = platform.files.map((key) => [key, release?.files?.[key]]).filter(([, f]) => f && typeof f.file === "string");
	// Сборка под систему есть, но файлов нет (latest.json не выложен) —
	// честно говорим и отправляем к варианту "в браузере".
	const missingFiles = platform.files.length > 0 && available.length === 0;
	const base = `download.platform.${platform.id}`;

	async function handleInstall() {
		prompt.prompt();
		await prompt.userChoice.catch(() => null);
		installPrompt.value = null;
	}

	return (
		<div class="download-body stack" style={{ "--gap": "var(--space-s)" }}>
			<p class="download-note">{t(`${base}.note`)}</p>
			{missingFiles ? (
				<p class="download-note">{t("download.filesMissing")}</p>
			) : (
				<>
					{available.length > 0 && (
						<div class="download-buttons row" style={{ "--gap": "var(--space-xs)" }}>
							{available.map(([key, f]) => (
								<a key={key} class={primary ? "btn btn--primary download-btn" : "btn btn--secondary download-btn"} href={DOWNLOAD_BASE + f.file} download>
									<IconDownload class="icon rigid" aria-hidden="true" />
									{t(`download.button.${key}`, { size: sizeLabel(f.size) })}
								</a>
							))}
						</div>
					)}
					{platform.id === "web" && prompt && (
						<button type="button" class={primary && available.length === 0 ? "btn btn--primary self-start" : "btn btn--secondary self-start"} onClick={handleInstall}>
							{t("download.platform.web.installButton")}
						</button>
					)}
					<ol class="download-steps">
						{Array.from({ length: platform.steps }, (_, i) => (
							<li key={i}>{t(`${base}.step${i + 1}`, { site: location.host })}</li>
						))}
					</ol>
				</>
			)}
		</div>
	);
}

export default function DownloadContent() {
	const { status, release } = useLatestRelease();
	const visitor = currentVisitorPlatform();
	// "other" (ChromeOS, неизвестное) — первым вариант "в браузере".
	const primaryId = PLATFORMS.some((p) => p.id === visitor) ? visitor : "web";
	const primary = PLATFORMS.find((p) => p.id === primaryId);
	const others = PLATFORMS.filter((p) => p.id !== primaryId);
	const files = release ? Object.entries(release.files).filter(([, f]) => f && typeof f.sha256 === "string") : [];

	return (
		<div class="download-page stack" style={{ "--gap": "var(--space-m)" }}>
			<header class="stack" style={{ "--gap": "var(--space-2xs)" }}>
				<h1>{t("download.title")}</h1>
				{status === "ready" && <p class="hero-lead">{t("download.versionLine", { version: release.version, date: formatDate(release.releasedAt) })}</p>}
				{status === "missing" && <p class="hero-lead">{t("download.unavailable")}</p>}
			</header>

			<section class="download-card download-card--primary stack" style={{ "--gap": "var(--space-s)" }} aria-labelledby="download-primary-title">
				<p class="download-eyebrow">{t("download.forYourDevice")}</p>
				<h2 id="download-primary-title">{t(`download.platform.${primary.id}.title`)}</h2>
				<PlatformBody platform={primary} release={release} primary />
			</section>

			<section class="stack" style={{ "--gap": "var(--space-xs)" }}>
				<h2 class="download-section-title">{t("download.otherSystems")}</h2>
				{others.map((p) => (
					<details key={p.id} class="download-card">
						<summary>{t(`download.platform.${p.id}.title`)}</summary>
						<PlatformBody platform={p} release={release} />
					</details>
				))}
			</section>

			{files.length > 0 && (
				<details class="download-checksums">
					<summary>{t("download.checksumTitle")}</summary>
					<p class="download-note">{t("download.checksumHint")}</p>
					<dl>
						{files.map(([key, f]) => (
							<div key={key}>
								<dt>{f.file}</dt>
								<dd>
									<code>{f.sha256}</code>
								</dd>
							</div>
						))}
					</dl>
				</details>
			)}
		</div>
	);
}
