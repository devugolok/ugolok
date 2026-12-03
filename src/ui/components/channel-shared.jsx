import { useState, useEffect, useRef, useMemo } from "preact/hooks";
import { publish, fetchProfiles } from "../signals/transport.js";
import { ensureProfilesFetched, profiles } from "../signals/contacts.js";
import { personLabel } from "../person-label.js";
import { createDraftPost, publishPost, editPost } from "../../domain/content/post.js";
import { addComment } from "../../domain/content/comments.js";
import { textAfterSend } from "../../domain/content/comment-send.js";
import { useAttachmentTray } from "../hooks/use-attachment-tray.js";
import { useUploadProgress } from "../hooks/use-upload-progress.js";
import UploadProgress from "./upload-progress.jsx";
import { useVoiceRecording } from "../hooks/use-voice-recording.js";
import { MAX_ATTACHMENTS_PER_MESSAGE } from "../../domain/files/attachment-validation.js";
import { getManifest } from "../../domain/files/content.js";
import { getFileKeyFor, projected } from "../signals/files.js";
import FilePicker from "./file-picker.jsx";
import AttachmentTray from "./media/attachment-tray.jsx";
import { ComposeAttachButtons, VoiceRecordingStatus } from "./compose-attach-tools.jsx";
import IconPaperclip from "../icons/paperclip.jsx";
import IconFolder from "../icons/folder.jsx";
import IconSend from "../icons/send.jsx";
import IconCross from "../icons/cross.jsx";
import IconCornerBack from "../icons/corner-back.jsx";
import IconMaximize from "../icons/maximize.jsx";
import IconMinimize from "../icons/minimize.jsx";
import { isComposeSubmitKey } from "../hooks/compose-submit-key.js";
import { t, errorMessage, currentLocale } from "../signals/i18n.js";
import SelectionFormatBar from "./selection-format-bar.jsx";
import PostEditor from "../editor/editor.jsx";
import { QuietRoomBar, ROOM_QUERY, ROOM_WIDE_QUERY } from "../editor/quiet-room.jsx";
import { useMediaQuery } from "../hooks/use-media-query.js";
import { usePostDraft } from "../hooks/use-post-draft.js";
import { newPostDraftKey, editPostDraftKey } from "../../domain/content/post-drafts.js";
import { parseRich } from "../../core/markdown/parse.js";
import { toPlainText } from "../../core/markdown/to-plain.js";
import { uploadTarget } from "../../domain/files/servers.js";
import { pendingAttachmentRef, resolvePendingAttachmentRefs } from "../../core/markdown/attachment-ref.js";
import { estimatePostEventBytes, POST_MAX_EVENT_BYTES, POST_MAX_PLAIN_LENGTH } from "../../domain/content/post-size.js";

// Пределы поста — domain/content/post-size.js: 40 000 видимых знаков и размер события relay.
// Форма считает их во время ввода по тексту с паузой редактора (и только когда он сменился),
// при отправке — по точному исходнику (editor flush). fill — заполненность по худшему из двух
// пределов (0..1+), счётчик показывается с 80 %.
export const POST_FILL_WARN = 0.8;
export function postTextProblems(text, { title = "", attachments = [], extraAttachments = 0 } = {}) {
	const plain = text ? toPlainText(parseRich(text)) : "";
	const plainLength = plain.length;
	const bytes = estimatePostEventBytes({ text, title: title.trim() || null, attachments, extraAttachments });
	return {
		emptyPost: text.length === 0 && attachments.length + extraAttachments === 0,
		plainTooLong: plainLength > POST_MAX_PLAIN_LENGTH,
		tooLarge: bytes > POST_MAX_EVENT_BYTES,
		fill: Math.max(plainLength / POST_MAX_PLAIN_LENGTH, bytes / POST_MAX_EVENT_BYTES),
		words: countWords(plain),
	};
}

// Слова для счётчика «Тихой комнаты»: последовательности букв/цифр (так считаются и японский,
// и китайский текст без пробелов — по иероглифу не делим, это приблизительный счётчик).
export function countWords(plain) {
	const m = plain.match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}'’-]*/gu);
	return m ? m.length : 0;
}

// Под полем: ошибка предела либо, с 80 %, сколько места занято. Ничего — пока места много.
function PostSizeNote({ problems }) {
	if (problems.plainTooLong || problems.tooLarge) {
		return (
			<p role="alert" style={{ color: "var(--bad)" }}>
				{problems.plainTooLong ? t("channel.composer.tooLongError", { max: POST_MAX_PLAIN_LENGTH.toLocaleString(currentLocale.value) }) : t("channel.composer.tooLargeError")}
			</p>
		);
	}
	if (problems.fill < POST_FILL_WARN) return null;
	return (
		<p class="t-meta" aria-live="polite">
			{t("channel.composer.sizeMeter", { percent: Math.floor(problems.fill * 100) })}
		</p>
	);
}

const COMMENT_MAX_LENGTH = 4000;

// CHANNEL-V2 часть D1 — isNpub добавлен: вызывающий код раньше не мог
// отличить настоящее имя от npub-заглушки и красил npub как обычное имя,
// из-за чего строка авторов читалась как набор ошибок.
// Серия правок 5 — полноэкранный режим формы записи (создание и правка): на
// телефоне писать пост в небольшом окне неудобно. Выход — той же кнопкой
// или Esc; прокрутка страницы под формой на это время отключена.
// С планшета (ROOM_QUERY) полноэкранный режим — «Тихая комната» (editor/quiet-room.jsx), и форма
// сразу открывается в ней; «Выйти»/Esc — к обычной форме, текст остаётся. На телефоне — как было.
// Возвращает [full, setFull, room]: room — null либо { wide } для PostEditor.
function useComposerFullscreen() {
	const roomCapable = useMediaQuery(ROOM_QUERY);
	const wide = useMediaQuery(ROOM_WIDE_QUERY);
	const [full, setFull] = useState(() => roomCapable);
	useEffect(() => {
		if (!full) return;
		function onKey(e) {
			// Esc в открытом окне поверх формы (ссылка, «Ещё», выбор файла) закрывает только его.
			if (e.key !== "Escape" || e.defaultPrevented || document.querySelector('[aria-modal="true"]')) return;
			setFull(false);
		}
		document.addEventListener("keydown", onKey);
		document.documentElement.classList.add("has-fullscreen-composer");
		return () => {
			document.removeEventListener("keydown", onKey);
			document.documentElement.classList.remove("has-fullscreen-composer");
		};
	}, [full]);
	return [full, setFull, full && roomCapable ? { wide } : null];
}

function composerClass(full, room) {
	if (room) return "composer-card composer-card--room box stack is-fullscreen";
	return full ? "composer-card box stack is-fullscreen" : "composer-card box stack";
}

function FullscreenToggle({ full, onToggle }) {
	const label = full ? t("channel.composer.fullscreenExit") : t("channel.composer.fullscreenEnter");
	return (
		<button type="button" class="icon-btn composer-fullscreen-toggle" aria-pressed={full} aria-label={label} title={label} onClick={onToggle}>
			{full ? <IconMinimize /> : <IconMaximize />}
		</button>
	);
}

// Картинка внутри текста (кнопка на панели редактора): файл уходит в лоток вложений как обычно,
// в текст у курсора встаёт ![имя](att:pending-<id>). При отправке, когда вложения залиты,
// временные ссылки заменяются на att:<digest> (resolve). Сопоставление — по самому File:
// uploadAll возвращает дескрипторы в порядке элементов лотка.
function useInlineImages(tray, editorHandle) {
	const inputRef = useRef(null);
	const pendingRef = useRef(new Map()); // pendingId -> File
	function onFiles(fileList) {
		const files = Array.from(fileList ?? []).filter((f) => f.type.startsWith("image/"));
		if (files.length === 0) return;
		tray.addFiles(files);
		const refs = files.map((file) => {
			const id = crypto.randomUUID();
			pendingRef.current.set(id, file);
			return { src: pendingAttachmentRef(id), alt: file.name.replace(/\.[^.]+$/, "") };
		});
		editorHandle.current?.insertImages(refs);
	}
	function resolve(text, items, uploaded) {
		if (!text.includes("att:pending-")) return text;
		const digestByFile = new Map();
		items.forEach((item, i) => {
			if (item.file && uploaded[i]) digestByFile.set(item.file, uploaded[i].manifestDigest);
		});
		const idToDigest = new Map();
		for (const [id, file] of pendingRef.current) if (digestByFile.has(file)) idToDigest.set(id, digestByFile.get(file));
		return resolvePendingAttachmentRefs(text, idToDigest);
	}
	const input = (
		<input
			ref={inputRef}
			type="file"
			accept="image/*"
			multiple
			style={{ display: "none" }}
			data-testid="inline-image-input"
			onChange={(e) => {
				onFiles(e.currentTarget.files);
				e.currentTarget.value = "";
			}}
		/>
	);
	return { open: () => inputRef.current?.click(), input, resolve };
}

export function commentAuthorInfo(pubkey) {
	const profile = profiles.value[pubkey];
	const label = personLabel(pubkey, profile);
	return { name: label.text, avatar: profile?.picture, isNpub: label.isNpub };
}

export function PostComposer({ ownerPubkey, privKey, dbKey, channelId, limiter, onPublished, onCancel }) {
	const [fullscreen, setFullscreen, room] = useComposerFullscreen();
	const [text, setText] = useState("");
	const textRef = useRef(text);
	textRef.current = text;
	const [title, setTitle] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const tray = useAttachmentTray({ maxItems: MAX_ATTACHMENTS_PER_MESSAGE });
	const up = useUploadProgress();
	const fileInputRef = useRef(null);
	const [filePickerOpen, setFilePickerOpen] = useState(false);

	const editorHandle = useRef(null);
	const images = useInlineImages(tray, editorHandle);
	// Черновик: восстановленный текст попадает в редактор пересозданием (key) — свой
	// документ ProseMirror читает initialSource только при создании.
	const [editor, setEditor] = useState({ key: 0, source: "" });
	const draft = usePostDraft({
		ownerPubkey,
		privKey,
		publish,
		dbKey,
		draftKey: newPostDraftKey(channelId),
		base: { text: "", title: "" },
		onRestore: (d) => {
			setText(d.text);
			setTitle(d.title);
			setEditor((prev) => ({ key: prev.key + 1, source: d.text }));
		},
	});
	const problems = useMemo(() => postTextProblems(text, { title, extraAttachments: tray.items.length }), [text, title, tray.items.length]);
	const { emptyPost, plainTooLong, tooLarge } = problems;

	async function handleSubmit(e) {
		e.preventDefault();
		if (busy) return;
		const text = editorHandle.current?.flush() ?? textRef.current;
		const exact = postTextProblems(text, { title, extraAttachments: tray.items.length });
		if (exact.emptyPost || exact.plainTooLong || exact.tooLarge) return;
		if (tray.items.some((item) => item.error)) return;
		if (!limiter.tryAction("post")) {
			setError(t("common.rateLimitError"));
			return;
		}
		setBusy(true);
		setError("");
		try {
			up.reset();
			const attachments = tray.items.length > 0 ? await tray.uploadAll(privKey, undefined, { journal: { purpose: "channel", target: channelId }, onBytes: up.onBytes }) : [];
			up.publishing();
			const finalText = images.resolve(text, tray.items, attachments);
			const { postId } = await createDraftPost(ownerPubkey, dbKey, channelId, { text: finalText, attachments, title: title.trim() || null });
			await publishPost(ownerPubkey, privKey, dbKey, postId, publish);
			await draft.discard();
			onPublished();
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setBusy(false);
			up.reset();
		}
	}

	async function handleAttachmentFromStorage([nodeId]) {
		setFilePickerOpen(false);
		const node = projected.value.nodes.get(nodeId);
		if (!node || node.kind !== "file") return;
		try {
			const manifest = await getManifest(node.blob, { serverUrl: uploadTarget() });
			const fileKey = await getFileKeyFor(node.blob);
			if (!fileKey) {
				setError(t("chat.window.fileKeyNotFoundError"));
				return;
			}
			tray.addFromStorage([{ manifestDigest: node.blob, fileKey, manifest }]);
		} catch (err) {
			setError(errorMessage(err));
		}
	}

	return (
		<>
		{/* Живой фидбек: аватар автора здесь не нёс информации (единственный
		    автор — сам пишущий, и так ясно) и отнимал место у поля ввода —
		    убран, форма растянута на всю ширину (composer-card больше не
		    ограничена 44rem, см. styles/screens/channel.css). */}
		<form class={composerClass(fullscreen, room)} onSubmit={handleSubmit} style={{ "--gap": "var(--space-s)", "--pad": "var(--space-m)" }}>
			{room ? (
				<QuietRoomBar heading={t("channel.composer.newPostHeading")} words={problems.words} fill={problems.fill} onExit={() => setFullscreen(false)} />
			) : (
				<FullscreenToggle full={fullscreen} onToggle={() => setFullscreen((v) => !v)} />
			)}
			{error && (
				<p role="alert" style={{ color: "var(--bad)" }}>
					{error}
				</p>
			)}
			{/* Заголовок виден сразу, как и при правке записи, — а не появляется только потом. */}
			<div class="stack" style={{ "--gap": "var(--space-3xs)" }}>
				<label class="post-title-label" for="new-post-title">{t("channel.composer.titleLabel")}</label>
				<input id="new-post-title" class="post-title-input" type="text" value={title} onInput={(e) => { setTitle(e.currentTarget.value); draft.change({ title: e.currentTarget.value }); }} />
			</div>
			<label class="visually-hidden" for="post-text">
				{t("channel.composer.postTextLabel")}
			</label>
			<PostEditor key={editor.key} initialSource={editor.source} onChange={(md) => { setText(md); draft.change({ text: md }); }} handleRef={editorHandle} onImage={images.open} heading={t("channel.composer.newPostHeading")} room={room} />
			{images.input}
			<PostSizeNote problems={problems} />
			<UploadProgress state={up.state} />
			{(tray.items.length > 0 || tray.errors.length > 0) && (
				<AttachmentTray items={tray.items} errors={tray.errors} onRemove={tray.remove} layout={tray.layout} onLayoutChange={tray.setLayout} />
			)}
			<div class="row" style={{ "--gap": "var(--space-s)", "--align": "center" }}>
				<input ref={fileInputRef} type="file" multiple style={{ display: "none" }} onChange={(e) => { tray.addFiles(e.currentTarget.files); e.currentTarget.value = ""; }} />
				<button type="button" class="btn btn--secondary" onClick={() => fileInputRef.current?.click()}>
					<IconPaperclip /> {t("channel.composer.attachButton")}
				</button>
				<button type="button" class="btn btn--secondary" onClick={() => setFilePickerOpen(true)}>
					<IconFolder /> {t("channel.composer.attachFromStorageButton")}
				</button>
				<span class="grow" />
				<button type="submit" class="btn btn--primary post-cta--compact" disabled={busy || emptyPost || plainTooLong || tooLarge || tray.items.some((item) => item.error)}>
					<IconSend /> {busy ? t("channel.composer.publishingButton") : t("channel.composer.publishButton")}
				</button>
				<button type="button" class="btn btn--secondary" onClick={() => { draft.discard(); onCancel(); }} disabled={busy}>
					<IconCross /> {t("common.cancel")}
				</button>
			</div>
		</form>
		{filePickerOpen && <FilePicker predicate={() => true} multiple={false} onSelect={handleAttachmentFromStorage} onCancel={() => setFilePickerOpen(false)} />}
		</>
	);
}

export function PostEditForm({ post, ownerPubkey, privKey, dbKey, limiter, onSaved, onCancel }) {
	const [fullscreen, setFullscreen, room] = useComposerFullscreen();
	const [text, setText] = useState(post.text || "");
	const textRef = useRef(text);
	textRef.current = text;
	const [title, setTitle] = useState(post.title || "");
	const [kept, setKept] = useState(() => [...(post.attachments ?? [])]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const tray = useAttachmentTray({ maxItems: Math.max(0, MAX_ATTACHMENTS_PER_MESSAGE - kept.length) });
	const up = useUploadProgress();
	const fileInputRef = useRef(null);
	const [filePickerOpen, setFilePickerOpen] = useState(false);

	const editorHandle = useRef(null);
	const images = useInlineImages(tray, editorHandle);
	const [editor, setEditor] = useState({ key: 0, source: post.text || "" });
	const draft = usePostDraft({
		ownerPubkey,
		privKey,
		publish,
		dbKey,
		draftKey: editPostDraftKey(post.id),
		base: { text: post.text || "", title: post.title || "" },
		onRestore: (d) => {
			setText(d.text);
			setTitle(d.title);
			setEditor((prev) => ({ key: prev.key + 1, source: d.text }));
		},
	});
	const problems = useMemo(() => postTextProblems(text, { title, attachments: kept, extraAttachments: tray.items.length }), [text, title, kept, tray.items.length]);
	const { emptyPost, plainTooLong, tooLarge } = problems;

	async function handleSubmit(e) {
		e.preventDefault();
		if (busy) return;
		const text = editorHandle.current?.flush() ?? textRef.current;
		const exact = postTextProblems(text, { title, attachments: kept, extraAttachments: tray.items.length });
		if (exact.emptyPost || exact.plainTooLong || exact.tooLarge) return;
		if (tray.items.some((item) => item.error)) return;
		if (!limiter.tryAction("post")) {
			setError(t("common.rateLimitError"));
			return;
		}
		setBusy(true);
		setError("");
		try {
			up.reset();
			const added = tray.items.length > 0 ? await tray.uploadAll(privKey, undefined, { journal: { purpose: "channel", target: post.channelId }, onBytes: up.onBytes }) : [];
			up.publishing();
			const finalText = images.resolve(text, tray.items, added);
			await editPost(ownerPubkey, privKey, dbKey, post.id, { text: finalText, attachments: [...kept, ...added], title: title.trim() || null }, publish);
			await draft.discard();
			onSaved();
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setBusy(false);
			up.reset();
		}
	}

	async function handleAttachmentFromStorage([nodeId]) {
		setFilePickerOpen(false);
		const node = projected.value.nodes.get(nodeId);
		if (!node || node.kind !== "file") return;
		try {
			const manifest = await getManifest(node.blob, { serverUrl: uploadTarget() });
			const fileKey = await getFileKeyFor(node.blob);
			if (!fileKey) {
				setError(t("chat.window.fileKeyNotFoundError"));
				return;
			}
			tray.addFromStorage([{ manifestDigest: node.blob, fileKey, manifest }]);
		} catch (err) {
			setError(errorMessage(err));
		}
	}

	return (
		<>
		<form class={composerClass(fullscreen, room)} onSubmit={handleSubmit} style={{ "--gap": "var(--space-s)", "--pad": "var(--space-s)" }}>
			{room ? (
				<QuietRoomBar heading={t("channel.composer.editPostHeading")} words={problems.words} fill={problems.fill} onExit={() => setFullscreen(false)} />
			) : (
				<FullscreenToggle full={fullscreen} onToggle={() => setFullscreen((v) => !v)} />
			)}
			{error && (
				<p role="alert" style={{ color: "var(--bad)" }}>
					{error}
				</p>
			)}
			<div class="stack" style={{ "--gap": "var(--space-3xs)" }}>
				<label class="post-title-label" for="edit-post-title">{t("channel.composer.titleLabel")}</label>
				<input id="edit-post-title" class="post-title-input" type="text" value={title} onInput={(e) => { setTitle(e.currentTarget.value); draft.change({ title: e.currentTarget.value }); }} />
			</div>
			<label class="visually-hidden" for="edit-post-text">
				{t("channel.composer.postTextLabel")}
			</label>
			<PostEditor key={editor.key} initialSource={editor.source} onChange={(md) => { setText(md); draft.change({ text: md }); }} handleRef={editorHandle} onImage={images.open} heading={t("channel.composer.editPostHeading")} room={room} />
			{images.input}
			<PostSizeNote problems={problems} />
			{kept.length > 0 && (
				<ul class="stack" style={{ "--gap": "var(--space-2xs)" }}>
					{kept.map((a, i) => (
						<li key={a.manifestDigest || i} class="bar" style={{ "--gap": "var(--space-2xs)", "--align": "center" }}>
							<span class="truncate grow">{a.name || a.mime || t("postCard.noTextFallback")}</span>
							<button type="button" class="icon-btn" onClick={() => setKept((prev) => prev.filter((_, j) => j !== i))} aria-label={t("common.delete")}>
								<IconCross />
							</button>
						</li>
					))}
				</ul>
			)}
			<UploadProgress state={up.state} />
			{(tray.items.length > 0 || tray.errors.length > 0) && (
				<AttachmentTray items={tray.items} errors={tray.errors} onRemove={tray.remove} layout={tray.layout} onLayoutChange={tray.setLayout} />
			)}
			<div class="row" style={{ "--gap": "var(--space-s)", "--align": "center" }}>
				<input ref={fileInputRef} type="file" multiple style={{ display: "none" }} onChange={(e) => { tray.addFiles(e.currentTarget.files); e.currentTarget.value = ""; }} />
				<button class="btn btn--secondary" type="button" onClick={() => fileInputRef.current?.click()}>
					<IconPaperclip /> {t("channel.composer.attachButton")}
				</button>
				<button class="btn btn--secondary" type="button" onClick={() => setFilePickerOpen(true)}>
					<IconFolder /> {t("channel.composer.attachFromStorageButton")}
				</button>
				<button class="btn btn--primary" type="submit" disabled={busy || emptyPost || plainTooLong || tooLarge || tray.items.some((item) => item.error)}>
					<IconSend /> {busy ? t("common.saving") : t("common.save")}
				</button>
				<button type="button" class="btn btn--secondary" onClick={() => { draft.discard(); onCancel(); }} disabled={busy}>
					<IconCross /> {t("common.cancel")}
				</button>
			</div>
		</form>
		{filePickerOpen && <FilePicker predicate={() => true} multiple={false} onSelect={handleAttachmentFromStorage} onCancel={() => setFilePickerOpen(false)} />}
		</>
	);
}

export function CommentComposer({ ownerPubkey, privKey, dbKey, channelId, postId, parentId, limiter, onSubmitted, onCancel, autoFocus, replyToName, quote }) {
	const [text, setText] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const tray = useAttachmentTray({ maxItems: MAX_ATTACHMENTS_PER_MESSAGE });
	const up = useUploadProgress();
	const voice = useVoiceRecording();
	const textareaRef = useRef(null);
	const captionRef = useRef(null);
	const author = commentAuthorInfo(ownerPubkey);
	useEffect(() => {
		ensureProfilesFetched([ownerPubkey], fetchProfiles).catch(() => {});
	}, [ownerPubkey]);

	async function handleSubmit(e) {
		e.preventDefault();
		if (busy || (text.length === 0 && tray.items.length === 0 && !voice.hasRecording)) return;
		if (tray.items.some((item) => item.error)) return;
		if (!limiter.tryAction("comment")) {
			setError(t("common.rateLimitError"));
			return;
		}
		setBusy(true);
		setError("");
		const sent = text;
		try {
			let attachments = [];
			up.reset();
			const journal = { purpose: "channel", target: channelId }; // как у поста: голосовое тоже в журнале загрузок
			if (tray.items.length > 0) attachments = await tray.uploadAll(privKey, undefined, { journal, onBytes: up.onBytes });
			else if (voice.hasRecording) {
				const descriptor = await voice.buildAttachment(privKey, { journal });
				if (descriptor) attachments = [descriptor];
			}
			up.publishing();
			await addComment(ownerPubkey, privKey, dbKey, channelId, postId, parentId, text, attachments, publish, { replyTo: quote ?? undefined });
			// Живой фидбег: найден попутно — текст не очищался после успешной
			// отправки (setText("") не звалось нигде), в отличие от остальных
			// композиторов (PostComposer/ChatComposer/ChannelComposer).
			// Убираем только отправленное: дописанное, пока комментарий уходил, не теряется (comment-send.js).
			setText((current) => textAfterSend(current, sent));
			tray.reset();
			voice.reset();
			onSubmitted();
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setBusy(false);
			up.reset();
		}
	}

	// Смайл (меню «+» -> «Смайлы») — комментарий сразу, минуя черновик text/tray.
	async function handleSendEmoji(char) {
		if (busy) return;
		if (!limiter.tryAction("comment")) {
			setError(t("common.rateLimitError"));
			return;
		}
		setBusy(true);
		setError("");
		try {
			await addComment(ownerPubkey, privKey, dbKey, channelId, postId, parentId, char, [], publish);
			onSubmitted();
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setBusy(false);
		}
	}

	// Та же разметка и вид, что у композера личного чата (chat.jsx) и общего чата канала (channel-composer.jsx):
	// плашка [+ · микрофон] [поле] [отправить], панель форматирования — под ней при выделении. Единственное отличие
	// комментария: ветка — при ответе на комментарий над плашкой стоит «Ответ: имя» с крестиком (как «reply-draft» в чате).
	const cannotSend = busy || (text.length === 0 && tray.items.length === 0 && !voice.hasRecording) || tray.items.some((item) => item.error);
	return (
		<div class="stack" style={{ "--gap": "var(--space-2xs)" }}>
			{error && (
				<p role="alert" style={{ color: "var(--bad)" }}>
					{error}
				</p>
			)}
			{onCancel && (
				<div class="reply-draft">
					<IconCornerBack aria-hidden="true" />
					<span class="reply-draft__body">
						<strong>{t("message.replyingTo", { name: replyToName || author.name })}</strong>
						{quote?.excerpt && <span class="reply-draft__text">{quote.excerpt}</span>}
					</span>
					<button type="button" class="icon-btn" onClick={onCancel} disabled={busy} aria-label={t("message.replyCancel")} title={t("message.replyCancel")}>
						<IconCross />
					</button>
				</div>
			)}
			{(tray.items.length > 0 || tray.errors.length > 0) && (
				<AttachmentTray
					items={tray.items}
					errors={tray.errors}
					onRemove={tray.remove}
					layout={tray.layout}
					onLayoutChange={tray.setLayout}
					caption={text}
					onCaptionChange={setText}
					captionMaxLength={COMMENT_MAX_LENGTH}
					captionRef={captionRef}
					captionDisabled={busy}
					onCaptionKeyDown={(e) => {
						if (!isComposeSubmitKey(e)) return;
						e.preventDefault();
						handleSubmit(e);
					}}
				/>
			)}
			{tray.items.length > 0 && <SelectionFormatBar key="caption" textareaRef={captionRef} value={text} onChange={setText} />}
			<UploadProgress state={up.state} publishKey="upload.progress.sending" />
			<VoiceRecordingStatus voice={voice} />
			<form class={tray.items.length > 0 ? "composer composer--caption-above" : "composer"} onSubmit={handleSubmit} aria-label={t("channel.commentComposer.ariaLabel")}>
				<div class="composer__attach">
					<ComposeAttachButtons tray={tray} voice={voice} disabled={busy} onError={setError} onSendEmoji={handleSendEmoji} />
				</div>
				{tray.items.length === 0 && (
					<>
						<label class="visually-hidden" for={`comment-text-${parentId}`}>
							{t("channel.commentComposer.label")}
						</label>
						<div class="composer__field">
							<textarea
								class="composer__input"
								id={`comment-text-${parentId}`}
								ref={textareaRef}
								value={text}
								maxLength={COMMENT_MAX_LENGTH}
								rows={1}
								placeholder={t("channel.commentComposer.placeholder")}
								autoFocus={autoFocus}
								onInput={(e) => setText(e.currentTarget.value)}
								onKeyDown={(e) => {
									if (!isComposeSubmitKey(e)) return;
									e.preventDefault();
									handleSubmit(e);
								}}
							/>
						</div>
					</>
				)}
				<button type="submit" class="icon-btn icon-btn--accent composer__send" disabled={cannotSend} aria-label={busy ? t("channel.commentComposer.sendingButton") : t("common.send")}>
					<IconSend />
				</button>
			</form>
			{tray.items.length === 0 && <SelectionFormatBar key="message" textareaRef={textareaRef} value={text} onChange={setText} />}
		</div>
	);
}
