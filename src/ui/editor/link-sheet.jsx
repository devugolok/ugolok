// Панель ссылки вместо window.prompt: адрес + текст, «Убрать / Отмена / Готово». На телефоне —
// лист снизу, с планшета — небольшое окно по центру (.sheet-backdrop--center). Не <form>:
// панель живёт внутри формы поста, вложенная форма недопустима — Enter обрабатывается сам.
import { useEffect, useRef, useState } from "preact/hooks";
import { t } from "../signals/i18n.js";
import IconCross from "../icons/cross.jsx";
import IconFormatLink from "../icons/format-link.jsx";
import { linkTarget, applyLink, removeLink } from "./link.js";

export default function LinkSheet({ view, onClose }) {
	const [target] = useState(() => linkTarget(view.state));
	const [url, setUrl] = useState(target.href ?? "");
	const [text, setText] = useState(target.text);
	const [rejected, setRejected] = useState(false);
	const urlRef = useRef(null);

	useEffect(() => {
		urlRef.current?.focus();
	}, []);
	useEffect(() => {
		function onKey(e) {
			if (e.key === "Escape") onClose();
		}
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [onClose]);

	function done() {
		if (!applyLink(view, target, url, text)) {
			setRejected(true);
			urlRef.current?.focus();
			return;
		}
		onClose();
	}
	function onEnter(e) {
		if (e.key !== "Enter") return;
		e.preventDefault();
		done();
	}

	const title = t("postEditor.linkTitle");
	return (
		<div class="sheet-backdrop sheet-backdrop--center" onClick={onClose}>
			<section class="sheet sheet--dialog" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
				<div class="sheet__grip" aria-hidden="true" />
				<header class="sheet__head">
					<IconFormatLink aria-hidden="true" />
					<h2 class="sheet__title">{title}</h2>
					<button type="button" class="icon-btn" onClick={onClose} aria-label={t("common.close")} title={t("common.close")}>
						<IconCross />
					</button>
				</header>
				<div class="stack" style={{ "--gap": "var(--space-3xs)" }}>
					<label for="post-link-url">{t("postEditor.linkUrlLabel")}</label>
					<input
						id="post-link-url"
						ref={urlRef}
						type="url"
						inputMode="url"
						autoComplete="off"
						autoCapitalize="off"
						spellcheck={false}
						placeholder="https://"
						value={url}
						aria-invalid={rejected ? "true" : undefined}
						onInput={(e) => {
							setUrl(e.currentTarget.value);
							setRejected(false);
						}}
						onKeyDown={onEnter}
					/>
					{rejected && (
						<p role="alert" class="t-hint" style={{ color: "var(--bad)" }}>
							{t("postEditor.linkRejected")}
						</p>
					)}
				</div>
				<div class="stack" style={{ "--gap": "var(--space-3xs)" }}>
					<label for="post-link-text">{t("postEditor.linkTextLabel")}</label>
					<input id="post-link-text" type="text" value={text} onInput={(e) => setText(e.currentTarget.value)} onKeyDown={onEnter} />
				</div>
				<div class="bar" style={{ "--gap": "var(--space-s)", "--align": "center" }}>
					{target.href !== null && (
						<button
							type="button"
							class="btn btn--secondary"
							onClick={() => {
								removeLink(view, target);
								onClose();
							}}
						>
							{t("postEditor.linkRemove")}
						</button>
					)}
					<span class="grow" />
					<button type="button" class="btn btn--secondary" onClick={onClose}>
						{t("common.cancel")}
					</button>
					<button type="button" class="btn btn--primary" onClick={done} disabled={url.trim() === ""}>
						{t("postEditor.linkDone")}
					</button>
				</div>
			</section>
		</div>
	);
}
