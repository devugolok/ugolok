// Окно переписки с контактом: сообщения, вложения, повтор запроса на открытие чата.
import { useState, useEffect, useLayoutEffect, useRef, useCallback } from "preact/hooks";
import { personLabel } from "../../person-label.js";
import { publish, publishToContact, fetchProfiles, fetchDeviceKeyPackages, refreshGroupMessageSubscription, nextLamportTick } from "../../signals/transport.js";
import { openChat, goTo, getChatBackTo } from "../../signals/place.js";
import { contacts, profiles, refreshProfiles } from "../../signals/contacts.js";
import { placeCall } from "../../signals/call.js";
import IconPhoneCall from "../../icons/phone-call.jsx";
import IconSend from "../../icons/send.jsx";
import IconEraser from "../../icons/eraser.jsx";
import { record as traceDelivery } from "../../../core/diag/delivery-trace.js";
import { messagingActivity, sendChatMessageAction, deleteChatMessageAction, deleteMessageForMeAction, clearChatHistoryAction, editChatMessageAction, reactChatMessageAction, markChatReadAction, saveChatDraftAction, resendChatOpenRequestAction, recoverChatConversationAction, restartInboxConversationAction } from "../../signals/chats.js";
import { refreshInboxRequests, acceptInboxRequestAction } from "../../signals/inbox.js";
import { loadChatWindow, loadChatChangesAfterSeq, markWindowLoaded, watchChatMessages, loadPendingOutgoingMsgIds, CHAT_WINDOW_LIMIT } from "../../../core/sync/lazy-chat.js";
import { applyChatWindowUpdate, scrollJumpBehavior } from "../../../core/sync/chat-scroll-model.js";
import { refreshUnreadMessagesCount } from "../../signals/notifications.js";
import { LastSeenLabel, AwaitingCommitterRow, AwaitingOwnDeviceRow } from "./clock-labels.jsx";
import { MAX_ATTACHMENTS_PER_MESSAGE } from "../../../domain/files/attachment-validation.js";
import MessageBubble from "../../components/message-bubble.jsx";
import AttachmentTray from "../../components/media/attachment-tray.jsx";
import { useAttachmentTray } from "../../hooks/use-attachment-tray.js";
import { uploadStageLabel } from "../../upload-stage-label.js";
import { useVoiceRecording } from "../../hooks/use-voice-recording.js";
import { ComposeAttachButtons, VoiceRecordingStatus } from "../../components/compose-attach-tools.jsx";
import ActionsMenu from "../../components/actions-menu.jsx";
import Screen from "../../components/screen.jsx";
import { openMedia } from "../../signals/media.js";
import AttachmentSlices from "../../components/media/attachment-slices.jsx";
import Avatar from "../../components/avatar.jsx";
import IconMagnifyingGlass from "../../icons/magnifying-glass.jsx";
import { t, tPlural, errorMessage } from "../../signals/i18n.js";
import { clampLastSeenAt } from "../../../domain/messaging/peer-presence.js";
import { armPeerCursorAck } from "../../../domain/messaging/chat.js";
import SelectionFormatBar from "../../components/selection-format-bar.jsx";
import EmojiGlyph from "../../components/emoji-glyph.jsx";
import QuoteSelectionButton from "../../components/quote-selection-button.jsx";
import IconCornerBack from "../../icons/corner-back.jsx";
import IconCross from "../../icons/cross.jsx";
import { buildReplyTo } from "../../../domain/messaging/reply.js";
import { parseStickerKey } from "../../../domain/content/sticker.js";
import { isComposeSubmitKey } from "../../hooks/compose-submit-key.js";
import { MAX_MESSAGE_LENGTH } from "./message-limits.js";
import { useChatDraft } from "./use-chat-draft.js";
import { usePeerPresence } from "./use-peer-presence.js";
import { chatAttachmentItems, mediaTarget } from "./chat-media.js";
import { chatBanners } from "./chat-banners.js";
import { useChatFollow } from "./use-chat-follow.js";
import { useMessageSlice } from "./use-message-slice.js";
import IconChevronDown from "../../icons/chevron-down.jsx";

export default function ChatWindow({ ownerPubkey, privKey, dbKey, contactPubkey }) {
	// Этап 60 — kind:445 (MLS group message, отправка/удаление/правка — все три
	// используют chat.js's sendMessage под капотом, см. deletions.js/edits.js)
	// не несёт тега #p (адресация по #h группы, эфемерный отправитель), поэтому
	// generic publish()'s auto-детект получателя тут не сработает — получатель
	// передаётся явно.
	const publishToChatPartner = (event) => publishToContact(event, contactPubkey);
	const [messages, setMessages] = useState([]);
	// msgId своих сообщений в очереди до установления переписки (см. selectAwaitingCommitter)
	const [pendingMsgIds, setPendingMsgIds] = useState(() => new Set());
	const [hasMore, setHasMore] = useState(false);
	const [error, setError] = useState("");
	// Заявка этого человека, если чат открыли из «Контактов» или по строке
	// входящих, а MLS-группы ещё нет. unreadable — «Принять» уже упёрлось
	// в старый ключ, сырой текст библиотеки сюда не кладём.
	const [inboxRequest, setInboxRequest] = useState(null);
	const [inviteError, setInviteError] = useState("");
	// Ответ на сообщение / цитата выделенного: ссылка, которая уйдёт вместе со следующим сообщением (domain/messaging/reply.js).
	const [replyDraft, setReplyDraft] = useState(null);
	// HEADERS (CONTRACTS.md §HEADERS), этап 1 — срез по типу вложения; "all" по
	// умолчанию сбрасывает его при каждом новом входе в чат (state локален
	// компоненту, не персистируется), продуктовое решение пользователя.
	const [typeFilter, setTypeFilter] = useState("all");
	const [attachmentLayout, setAttachmentLayout] = useState("grid");
	// Ошибки самой отправки (текст/вложение/голос) — отдельно от error (тот уходит в
	// ленту сообщений через Screen's children и не виден пользователю при длинной
	// истории). Рендерится в footer, рядом с кнопкой "Отправить" — там, где
	// пользователь только что кликнул.
	const [composeError, setComposeError] = useState("");
	const [busy, setBusy] = useState(false);
	const busyRef = useRef(false);
	// Текст поля ввода и его черновик (задержка 1 с, сохранение при уходе) — use-chat-draft.js.
	const { text, setText, applyTextChange, draftSave } = useChatDraft({ ownerPubkey, privKey, dbKey, contactPubkey });
	const composerTextareaRef = useRef(null);
	const captionRef = useRef(null);
	// Вход в чат по-прежнему открывает низ переписки: хук начинает с «были у низа».
	// Своё сообщение зовёт requestStick(). Чужое, пока человек читает выше, низ не
	// трогает — счётчик и кнопка. Компонент монтируется заново на каждый чат (key),
	// позиция чужой переписки сюда не переезжает.
	// Сначала follow, потом срез: прокрутка к низу должна случиться раньше,
	// чем срез снимет положение кадра.
	const { bottomRef, newCount, jumpToLatest, preparePrepend, requestStick, stickIfFollowing, restorePin, scrollIsOwn } = useChatFollow(messages);
	const slice = useMessageSlice(messages, bottomRef, stickIfFollowing, restorePin, scrollIsOwn);
	const pendingJumpRef = useRef(null);
	useLayoutEffect(() => {
		const id = pendingJumpRef.current;
		if (!id) return;
		const el = document.querySelector(`.message-list [data-msg-id="${id}"]`);
		if (!el) return;
		pendingJumpRef.current = null;
		el.scrollIntoView({ block: "center", behavior: scrollJumpBehavior() });
		el.classList.add("is-jump-target");
		setTimeout(() => el.classList.remove("is-jump-target"), 1600);
	}, [slice.start, slice.end, messages]);
	const messagesRef = useRef(messages);
	messagesRef.current = messages;
	const hasMoreRef = useRef(hasMore);
	hasMoreRef.current = hasMore;
	const expandedRef = useRef(false);
	const seenSeqRef = useRef(0);
	const droppedRef = useRef(new Set());

	// Этап 29 — вложения; этап B4 — лоток мультивыбора (useAttachmentTray, B3).
	// Лоток и voice (запись, useVoiceRecording) ВЗАИМОИСКЛЮЧАЮЩИЕ — сообщение
	// несёт либо вложения, либо голосовое, не оба сразу (тот же принцип, что
	// большинство мессенджеров). Кнопки/UI записи — ComposeAttachButtons/
	// VoiceRecordingStatus (compose-attach-tools.jsx), общие с CommentComposer/
	// ChannelComposer (живой фидбег — три композитора должны выглядеть и уметь
	// одно и то же).
	const tray = useAttachmentTray({ maxItems: MAX_ATTACHMENTS_PER_MESSAGE });
	const voice = useVoiceRecording();
	const [uploadingAttachment, setUploadingAttachment] = useState(false);
	const [uploadFraction, setUploadFraction] = useState(0);
	const [uploadInfo, setUploadInfo] = useState(null);
	const onUploadBytes = useCallback((fraction, info) => {
		setUploadFraction(fraction);
		setUploadInfo(info ?? null);
	}, []);

	useEffect(() => {
		// Найденный баг (пользователь): при входе в чат подтягиваем СВЕЖИЙ профиль
		// собеседника (refreshProfiles), а не только "если ещё не кэширован".
		// Подтверждённое отсутствие kind 0 refreshProfiles сам не повторяет.
		refreshProfiles([contactPubkey], fetchProfiles).catch(() => {});
	}, [contactPubkey]);

	useEffect(() => {
		let cancelled = false;
		refreshInboxRequests(ownerPubkey, dbKey)
			.then((rows) => {
				if (cancelled) return;
				setInboxRequest(rows.find((row) => row.senderPubkey === contactPubkey) ?? null);
			})
			.catch((err) => {
				if (!cancelled) setInviteError(errorMessage(err));
			});
		return () => {
			cancelled = true;
		};
	}, [ownerPubkey, dbKey, contactPubkey, messagingActivity.value]);

	// Страховка живого обновления: строки этой переписки в IndexedDB изменились —
	// перечитываем окно, даже если bumpMessagingActivity по дороге не случился.
	const [dbTick, setDbTick] = useState(0);
	useEffect(() => {
		if (!ownerPubkey || !contactPubkey) return undefined;
		return watchChatMessages(ownerPubkey, contactPubkey, () => setDbTick((n) => n + 1));
	}, [ownerPubkey, contactPubkey]);

	useEffect(() => {
		let cancelled = false;
		async function load() {
			let result;
			try {
				result = await gatherWindow();
			} catch (err) {
				if (!cancelled) setError(errorMessage(err));
				return;
			}
			if (cancelled) return;
			commitWindow(result);
			const freshWindow = result.fresh.messages;
			if (freshWindow.length > 0) {
				const lastLamportTs = freshWindow[freshWindow.length - 1].lamportTs;
				// НАЙДЕНО ПОЛЬЗОВАТЕЛЕМ (этап 47-довесок): прочтение — ЛОКАЛЬНОЕ действие,
				// не бампает messagingActivity (тот бампается только входящими событиями из
				// transport.js) — без явного пересчёта здесь бейдж "Сообщения [N]" в нave
				// оставался бы прежним навсегда после открытия чата.
				// Счётчик на кнопке «вниз» — местный, прочитанность на сервере он не заменяет.
				await markChatReadAction(ownerPubkey, privKey, dbKey, contactPubkey, lastLamportTs, publish).catch(() => {});
				refreshUnreadMessagesCount(ownerPubkey).catch(() => {});
				if (typeof document === "undefined" || document.visibilityState === "visible") {
					armPeerCursorAck(ownerPubkey, privKey, dbKey, contactPubkey, publishToChatPartner);
				}
			}
		}
		load();
		return () => {
			cancelled = true;
		};
		// messagingActivity.value — находка 2: новое входящее сообщение перезагружает окно
	}, [ownerPubkey, privKey, contactPubkey, messagingActivity.value, dbTick]);

	function handleTextInput(e) {
		applyTextChange(e.currentTarget.value);
	}

	function commitWindow(result) {
		setPendingMsgIds(result.pending);
		setMessages(result.next);
		if (result.hasMore !== undefined) setHasMore(result.hasMore);
		if (result.seenSeq > seenSeqRef.current) seenSeqRef.current = result.seenSeq;
	}

	// collapse — своя отправка и очистка: снова только последние N, низ экрана.
	// Иначе уже подгруженная вверх история остаётся на месте, а хвост обновляется.
	async function gatherWindow({ collapse = false, dropIds = [] } = {}) {
		for (const id of dropIds) droppedRef.current.add(id);
		if (collapse) expandedRef.current = false;
		const keepExpanded = !collapse && expandedRef.current && messagesRef.current.length > 0;
		const [fresh, pending, changes] = await Promise.all([
			loadChatWindow(ownerPubkey, contactPubkey, dbKey, { limit: CHAT_WINDOW_LIMIT }),
			loadPendingOutgoingMsgIds(ownerPubkey, contactPubkey),
			keepExpanded ? loadChatChangesAfterSeq(ownerPubkey, contactPubkey, dbKey, seenSeqRef.current) : Promise.resolve(null),
		]);
		const dropped = droppedRef.current;
		let next;
		let hasMore;
		if (keepExpanded) {
			next = applyChatWindowUpdate(messagesRef.current, {
				tail: fresh.messages,
				newcomers: changes?.newcomers ?? [],
				updates: changes?.updates ?? [],
				deletedIds: [...(changes?.deletedIds ?? []), ...dropped],
				keepOlderNewcomers: !hasMoreRef.current,
			});
		} else {
			next = fresh.messages.filter((message) => !dropped.has(message.msgId));
			hasMore = fresh.hasMore;
		}
		let seenSeq = Math.max(seenSeqRef.current, changes?.maxSeq ?? 0);
		for (const message of next) if (message.seq > seenSeq) seenSeq = message.seq;
		return { fresh, pending, next, hasMore, seenSeq };
	}

	async function reloadWindow(options) {
		commitWindow(await gatherWindow(options));
	}

	async function handleLoadMore() {
		if (messages.length === 0) return;
		const oldestSeq = messages[0].seq;
		const { messages: older, hasMore: more } = await loadChatWindow(ownerPubkey, contactPubkey, dbKey, { limit: CHAT_WINDOW_LIMIT, beforeSeq: oldestSeq });
		preparePrepend();
		expandedRef.current = true;
		setMessages((prev) => {
			const ids = new Set(prev.map((message) => message.msgId));
			return [...older.filter((message) => !ids.has(message.msgId)), ...prev];
		});
		setHasMore(more);
		if (older.length > 0) await markWindowLoaded(ownerPubkey, dbKey, contactPubkey, older[0].seq);
	}

	// Строит дескриптор вложения (F-AT-02) из выбранного файла или записанного голоса.
	// Возвращает undefined, если нечего прикреплять (обычное текстовое сообщение).
	// Этап B4 медиа-подсистемы — лоток и голос взаимоисключающие (гарантировано
	// UI: старт записи вызывает tray.reset(), выбор файла сбрасывает запись),
	// поэтому здесь простое ветвление, не слияние.
	async function buildOutgoingAttachments() {
		const journal = { purpose: "dm", target: contactPubkey }; // ТЗ-03: куда уходит файл
		if (tray.items.length > 0) return tray.uploadAll(privKey, undefined, { journal, onBytes: onUploadBytes });
		if (voice.hasRecording) {
			const descriptor = await voice.buildAttachment(privKey, { journal });
			return descriptor ? [descriptor] : undefined;
		}
		return undefined;
	}

	async function handleSend(e) {
		e.preventDefault();
		if (busyRef.current) return;
		if (text.length === 0 && tray.items.length === 0 && !voice.hasRecording) return; // нечего отправлять
		if (tray.items.some((item) => item.error)) return; // невалидное вложение — сначала убрать/заменить
		if (text.length > MAX_MESSAGE_LENGTH) {
			setComposeError(t("chat.window.messageTooLong", { max: MAX_MESSAGE_LENGTH }));
			return;
		}
		busyRef.current = true;
		setComposeError("");
		setBusy(true);
		traceDelivery("ui.send.click", { contactPubkey });
		try {
			// Загрузка на Blossom (если есть вложение) — ДО тика Lamport-часов и
			// отправки: сбой загрузки не должен продвигать часы/создавать пустой tick
			// впустую, и вложение/голос ОСТАЮТСЯ в состоянии компоновки для повторной
			// попытки (не теряются на сетевой ошибке).
			setUploadingAttachment(true);
			const attachments = await buildOutgoingAttachments();
			setUploadingAttachment(false);

			const lamportTs = await nextLamportTick(ownerPubkey);
			const replyTo = replyDraft ?? undefined;
			let released = false;
			const releaseComposer = () => {
				if (released) return;
				released = true;
				setUploadingAttachment(false);
				setUploadFraction(0);
				setUploadInfo(null);
				draftSave.cancel();
				setText("");
				setReplyDraft(null);
				tray.reset();
				voice.reset();
				saveChatDraftAction(ownerPubkey, privKey, dbKey, contactPubkey, "", publish).catch(() => {});
				// Своё сообщение возвращает к низу, даже если до этого читали историю.
				// Чужое входящее этот флаг не ставит.
				requestStick();
				// busy не снимаем: publish ещё идёт, второй send в ту же группу
				// разошёлся бы с finally этого вызова.
			};
			await sendChatMessageAction(
				ownerPubkey,
				privKey,
				dbKey,
				contactPubkey,
				text,
				lamportTs,
				publishToChatPartner,
				fetchDeviceKeyPackages,
				refreshGroupMessageSubscription,
				attachments,
				{ replyTo, onQueued: releaseComposer },
			);
			releaseComposer();
			await reloadWindow({ collapse: true });
		} catch (err) {
			setComposeError(errorMessage(err));
		} finally {
			setUploadingAttachment(false);
			busyRef.current = false;
			setBusy(false);
		}
	}

	// Смайл (меню «+» -> «Смайлы») отправляется СРАЗУ отдельным сообщением, минуя
	// черновик text/tray/recordedVoiceBlob — клик не должен трогать то, что
	// пользователь уже набирает в поле ввода.
	async function sendQuickMessage(value) {
		if (busyRef.current) return;
		busyRef.current = true;
		setComposeError("");
		setBusy(true);
		try {
			const lamportTs = await nextLamportTick(ownerPubkey);
			await sendChatMessageAction(ownerPubkey, privKey, dbKey, contactPubkey, value, lamportTs, publishToChatPartner, fetchDeviceKeyPackages, refreshGroupMessageSubscription, undefined, { replyTo: replyDraft ?? undefined });
			setReplyDraft(null);
			requestStick();
			await reloadWindow({ collapse: true });
		} catch (err) {
			setComposeError(errorMessage(err));
		} finally {
			busyRef.current = false;
			setBusy(false);
		}
	}

	async function handleDeleteForBoth(msgId) {
		if (busyRef.current) return;
		busyRef.current = true;
		setBusy(true);
		try {
			const lamportTs = await nextLamportTick(ownerPubkey);
			await deleteChatMessageAction(ownerPubkey, privKey, dbKey, contactPubkey, msgId, lamportTs, publishToChatPartner);
			await reloadWindow();
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			busyRef.current = false;
			setBusy(false);
		}
	}

	// "Удалить у себя" — чисто локально (нет сети, нет ожидания relay) — busy-блокировка
	// не нужна, но reloadWindow всё равно async.
	async function handleDeleteForMe(msgId) {
		try {
			await deleteMessageForMeAction(ownerPubkey, contactPubkey, msgId);
			await reloadWindow({ dropIds: [msgId] });
		} catch (err) {
			setError(errorMessage(err));
		}
	}

	// Вложения ленты и плейлист просмотрщика — chat-media.js (чистые функции).
	function openFilteredMedia(typeFilter, message, attachment) {
		const target = mediaTarget(messages, message, attachment, typeFilter);
		if (target) openMedia(target);
	}
	function openAttachment(message, attachment) {
		const target = mediaTarget(messages, message, attachment);
		if (target) openMedia(target);
	}

	async function handleClearHistory() {
		if (!window.confirm(t("chat.window.clearHistoryConfirm"))) return;
		try {
			await clearChatHistoryAction(ownerPubkey, contactPubkey);
			droppedRef.current = new Set();
			await reloadWindow({ collapse: true });
		} catch (err) {
			setError(errorMessage(err));
		}
	}

	async function handleEdit(msgId, newText) {
		if (busyRef.current) return;
		if (newText.length > MAX_MESSAGE_LENGTH) {
			setError(t("chat.window.messageTooLong", { max: MAX_MESSAGE_LENGTH }));
			return;
		}
		busyRef.current = true;
		setBusy(true);
		try {
			const lamportTs = await nextLamportTick(ownerPubkey);
			await editChatMessageAction(ownerPubkey, privKey, dbKey, contactPubkey, msgId, newText, lamportTs, publishToChatPartner);
			await reloadWindow();
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			busyRef.current = false;
			setBusy(false);
		}
	}

	const profile = profiles.value[contactPubkey];
	const displayName = personLabel(contactPubkey, profile).text;

	// Ответ/цитата/реакция/переход к исходному сообщению.
	function replyAuthorName(pubkey) {
		return pubkey === ownerPubkey ? t("message.replyYou") : personLabel(pubkey, profiles.value[pubkey]).text;
	}
	function startReply(message, quote) {
		const replyTo = buildReplyTo(message, quote);
		if (!replyTo) return;
		setReplyDraft(replyTo);
		composerTextareaRef.current?.focus();
	}
	function quoteSelection(msgId, quoteText) {
		const message = messages.find((m) => m.msgId === msgId);
		if (message) startReply(message, quoteText);
	}
	async function handleReact(msgId, emojiId) {
		try {
			const lamportTs = await nextLamportTick(ownerPubkey);
			await reactChatMessageAction(ownerPubkey, privKey, dbKey, contactPubkey, msgId, emojiId, lamportTs, publishToChatPartner);
			await reloadWindow();
		} catch (err) {
			setError(errorMessage(err));
		}
	}
	function jumpToMessage(msgId) {
		const el = document.querySelector(`.message-list [data-msg-id="${msgId}"]`);
		if (el) {
			pendingJumpRef.current = null;
			el.scrollIntoView({ block: "center", behavior: scrollJumpBehavior() });
			el.classList.add("is-jump-target");
			setTimeout(() => el.classList.remove("is-jump-target"), 1600);
			return;
		}
		// Сообщение в загруженном окне, но не в кадре: срез его смонтирует,
		// переход доделает эффект выше. Дальше истории кнопки нет — как раньше.
		if (!slice.reveal(msgId)) return;
		pendingJumpRef.current = msgId;
	}

	// Этап 1 (MESSAGE-DELIVERY-TZ.md, З1.4) — плашка выводится из ДАННЫХ, не из
	// локального состояния конкретного клика: строка "queued" уже своего
	// сообщения означает "переписка ещё не создана, жду коммиттера/sibling-
	// Welcome" (chat.js, ensureChatEstablished И3/И4), независимо от того, кто
	// и когда нажал "Отправить" — переживает reload и работает даже если
	// сообщение было отправлено в прошлой сессии. Исчезает сама, как только
	// messagingActivity перезагрузит окно и статус сменится (drain выполнился).
	// Живой прогон 0.0.27: "queued" — ещё и «отправка идёт прямо сейчас» (строка пишется до сети),
	// поэтому одного статуса мало — плашка только для сообщений из очереди pendingOutgoingMessages.
	const { awaitingCommitter, awaitingOwnDevice, oldestQueuedAt, pendingStrangerAcceptance } = chatBanners({ messages, ownerPubkey, pendingMsgIds, contacts: contacts.value, contactPubkey });

	// «был в сети», «ждёт N мин» и кнопка «повторить» зависят от времени — они в clock-labels.jsx
	// со своей подпиской на часы, само окно (и лента) по тику часов не перерисовывается.
	const { lastSeenAt, peerCursor } = usePeerPresence({ ownerPubkey, privKey, dbKey, contactPubkey });

	const [resendState, setResendState] = useState(null); // null | "sending" | "sent" | "failed"
	async function handleResendChatOpenRequest() {
		setResendState("sending");
		try {
			const result = await resendChatOpenRequestAction(privKey, contactPubkey, publishToChatPartner);
			setResendState(result?.ok === false ? "failed" : "sent");
		} catch {
			setResendState("failed");
		}
		setTimeout(() => setResendState(null), 4000);
	}

	async function handleAcceptInvite() {
		if (busyRef.current) return;
		busyRef.current = true;
		setBusy(true);
		setInviteError("");
		try {
			await acceptInboxRequestAction(ownerPubkey, privKey, dbKey, contactPubkey, refreshGroupMessageSubscription, publish, { navigate: false });
			setInboxRequest(null);
		} catch (err) {
			setInviteError(errorMessage(err));
		} finally {
			busyRef.current = false;
			setBusy(false);
		}
	}

	async function handleStartOverInvite() {
		if (busyRef.current) return;
		busyRef.current = true;
		setBusy(true);
		setInviteError("");
		try {
			await restartInboxConversationAction(ownerPubkey, privKey, dbKey, contactPubkey, publish, fetchDeviceKeyPackages, refreshGroupMessageSubscription);
			setInboxRequest(null);
		} catch (err) {
			setInviteError(errorMessage(err));
		} finally {
			busyRef.current = false;
			setBusy(false);
		}
	}

	const [recoverState, setRecoverState] = useState(null); // null | "busy" | "failed"
	async function handleRecoverChat() {
		setRecoverState("busy");
		try {
			await recoverChatConversationAction(ownerPubkey, privKey, dbKey, contactPubkey, publishToChatPartner, fetchDeviceKeyPackages, refreshGroupMessageSubscription);
			setRecoverState(null);
		} catch (e) {
			console.warn("recoverChat:", e);
			setRecoverState("failed");
			setTimeout(() => setRecoverState(null), 4000);
		}
	}

	// «Назад» ведёт туда, откуда пришли: из «Контактов» — в контакты, иначе в список чатов.
	const backTo = getChatBackTo();
	const chatBreadcrumb = backTo
		? { label: t("nav.contacts"), onBack: () => goTo(backTo) }
		: { label: t("shell.navChats"), onBack: () => openChat(null) };

	return (
		<Screen
			breadcrumb={chatBreadcrumb}
			lead={<Avatar src={profile?.picture} name={displayName} size="l" />}
			title={displayName}
			subtitle={clampLastSeenAt(lastSeenAt) == null ? undefined : <LastSeenLabel lastSeenAt={lastSeenAt} />}
			actions={
				<>
					{/* Найдено пользователем (мобильный) — текст кнопки никогда не
					    сжимался в иконку: готовое правило .header-actions .btn-label
					    {display:none} (@container width<30rem) существовало, но
					    текст нигде не был обёрнут в этот класс — "Позвонить" с
					    полным текстом распирал и без того тесную строку шапки
					    (шла внахлёст с глобальным бургером в углу). */}
					<button type="button" class="icon-btn" onClick={() => placeCall(contactPubkey)} aria-label={t("contacts.callAria", { name: displayName })}>
						<IconPhoneCall />
					</button>
					<ActionsMenu label={t("chat.window.chatMenuAria")}>
						{/* Живой фидбег — пункт добавлен заранее (вид меню важнее самой
						    функции на этом этапе), сама функциональность (поиск по
						    сообщениям чата) — отдельная задача, disabled до её реализации. */}
						<button type="button" disabled title={t("chat.window.searchChatSoon")}>
							<IconMagnifyingGlass /> {t("chat.window.searchChatMenu")}
						</button>
						<button type="button" class="danger" onClick={handleClearHistory}>
							<IconEraser /> {t("chat.window.clearHistoryMenu")}
						</button>
					</ActionsMenu>
				</>
			}
			feed
			footer={
				<div class="stack" style={{ "--gap": "var(--space-2xs)" }}>
					{awaitingOwnDevice && <AwaitingOwnDeviceRow oldestQueuedAt={oldestQueuedAt} recoverState={recoverState} onRecover={handleRecoverChat} />}
					{awaitingCommitter && !awaitingOwnDevice && <AwaitingCommitterRow oldestQueuedAt={oldestQueuedAt} resendState={resendState} onResend={handleResendChatOpenRequest} />}

					{composeError && (
						<p role="alert" style={{ color: "var(--bad)" }}>
							{composeError}
						</p>
					)}

					{replyDraft && (
						<div class="reply-draft">
							<IconCornerBack aria-hidden="true" />
							<span class="reply-draft__body">
								<strong>{t("message.replyingTo", { name: replyAuthorName(replyDraft.senderPubkey) })}</strong>
								<span class="reply-draft__text">
									{parseStickerKey(replyDraft.excerpt) ? <EmojiGlyph id={parseStickerKey(replyDraft.excerpt)} /> : replyDraft.excerpt || (replyDraft.att ? t("message.replyAttachment") : "…")}
								</span>
							</span>
							<button type="button" class="icon-btn" onClick={() => setReplyDraft(null)} aria-label={t("message.replyCancel")} title={t("message.replyCancel")}>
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
							onCaptionChange={applyTextChange}
							captionMaxLength={MAX_MESSAGE_LENGTH}
							captionRef={captionRef}
							captionDisabled={busy}
							onCaptionKeyDown={(e) => {
								if (!isComposeSubmitKey(e)) return;
								e.preventDefault();
								handleSend(e);
							}}
						/>
					)}
					{tray.items.length > 0 && <SelectionFormatBar key="caption" textareaRef={captionRef} value={text} onChange={applyTextChange} />}

					<VoiceRecordingStatus voice={voice} />

					{uploadingAttachment && (
						<p class="recording-status" role="status">
							<span class="spinner" aria-hidden="true" /> {uploadInfo?.phase ? uploadStageLabel(t, { ...uploadInfo, fraction: uploadFraction }) : t("chat.window.uploadingAttachment")}
							<progress class="upload-progress" max="100" value={Math.round(uploadFraction * 100)} aria-label={t("chat.window.uploadingAttachment")} />
							<span class="upload-percent">{Math.round(uploadFraction * 100)}%</span>
						</p>
					)}

					<form class={tray.items.length > 0 ? "composer composer--caption-above" : "composer"} onSubmit={handleSend}>
						<div class="composer__attach">
							<ComposeAttachButtons tray={tray} voice={voice} onError={setError} onSendEmoji={sendQuickMessage} />
						</div>
						{tray.items.length === 0 && (
							<>
								<label class="visually-hidden" for="chat-message-input">
									{t("chat.window.messageLabel")}
								</label>
								<div class="composer__field">
									<textarea
										id="chat-message-input"
										ref={composerTextareaRef}
										class="composer__input"
										value={text}
										placeholder={t("chat.window.messageLabel")}
										maxLength={MAX_MESSAGE_LENGTH}
										onInput={handleTextInput}
										onKeyDown={(e) => {
											if (!isComposeSubmitKey(e)) return;
											e.preventDefault();
											handleSend(e);
										}}
										rows={1}
									/>
								</div>
							</>
						)}
						<button
							type="submit"
							class="icon-btn icon-btn--accent composer__send"
							style={{ "--align": "center", justifyContent: "center" }}
							disabled={busy || (text.length === 0 && tray.items.length === 0 && !voice.hasRecording) || tray.items.some((item) => item.error)}
							aria-label={t("common.send")}
						>
							<IconSend />
						</button>
					</form>
					{/* Панель выделения — ПОД полем: системное меню выделения Android рисуется НАД выделенным текстом и
					    перекрывалось панелью, стоявшей над полем. */}
					{tray.items.length === 0 && <SelectionFormatBar key="message" textareaRef={composerTextareaRef} value={text} onChange={applyTextChange} />}
				</div>
			}
		>
			<AttachmentSlices
				items={chatAttachmentItems(messages)}
				typeFilter={typeFilter}
				onSelectType={setTypeFilter}
				layout={attachmentLayout}
				onLayoutChange={setAttachmentLayout}
				onOpenItem={(item) => openFilteredMedia(typeFilter, item.message, item.attachment)}
			>
				{error && (
					<p role="alert" style={{ color: "var(--bad)" }}>
						{error}
					</p>
				)}
				{inboxRequest && (
					<div class="stack" style={{ "--gap": "var(--space-2xs)" }}>
						<p role={inviteError || inboxRequest.unreadable ? "alert" : "status"} style={{ color: inviteError || inboxRequest.unreadable ? "var(--bad)" : "var(--muted)" }}>
							{inviteError || (inboxRequest.unreadable ? t("errors.welcomeForRetiredKey") : t("chat.window.pendingInvite"))}
						</p>
						<div class="row" style={{ "--gap": "var(--space-2xs)", "--align": "center" }}>
							<button type="button" class="btn btn--secondary" disabled={busy} onClick={handleAcceptInvite}>
								{t("contacts.acceptButton")}
							</button>
							<button type="button" class="btn btn--secondary" disabled={busy} onClick={handleStartOverInvite}>
								{t("chat.list.startOver")}
							</button>
						</div>
					</div>
				)}
				{hasMore && (
					<button class="btn btn--secondary" type="button" onClick={handleLoadMore}>
						{t("chat.window.loadOlderButton")}
					</button>
				)}
				{messages.length === 0 && <p style={{ color: "var(--muted)" }}>{t("chat.window.noMessagesYet")}</p>}
				<div class="message-list stack">
					{slice.topPx > 0 && <div class="message-slice-pad" style={{ blockSize: `${slice.topPx}px` }} aria-hidden="true" />}
					<div class="message-slice stack">
						{messages.slice(slice.start, slice.end).map((message) => {
							const isOwn = message.senderPubkey === ownerPubkey;
							return (
								<MessageBubble
									key={message.msgId}
									message={message}
									isOwn={isOwn}
									onDeleteForMe={handleDeleteForMe}
									onDeleteForBoth={isOwn ? handleDeleteForBoth : undefined}
									onEdit={isOwn ? handleEdit : undefined}
									onReply={(m) => startReply(m)}
									onReact={handleReact}
									myPubkey={ownerPubkey}
									replyAuthorName={replyAuthorName}
									onJumpToMessage={jumpToMessage}
									maxLength={MAX_MESSAGE_LENGTH}
									onOpenAttachment={openAttachment}
									pendingAcceptance={pendingStrangerAcceptance}
									deliveredUpTo={peerCursor.deliveredUpTo}
									readUpTo={peerCursor.readUpTo}
								/>
							);
						})}
					</div>
					{slice.bottomPx > 0 && <div class="message-slice-pad" style={{ blockSize: `${slice.bottomPx}px` }} aria-hidden="true" />}
					{newCount > 0 && (
						<button type="button" class="chat-jump" onClick={jumpToLatest}>
							<IconChevronDown aria-hidden="true" />
							{tPlural("chat.window.newMessages", newCount)}
						</button>
					)}
					<div ref={bottomRef} />
				</div>
				<QuoteSelectionButton onQuote={quoteSelection} />
			</AttachmentSlices>
		</Screen>
	);
}

// "Написать" (header-actions ChatList) — короткая форма "кому/текст/вложение",
// БЕЗ повторной реализации отправки+вложений: и то, и другое — те же функции,
// что уже использует ChatWindow (sendChatMessageAction/buildOutgoingAttachment
// логика вложения скопирована в укороченном виде — без голосовых/из хранилища,
// пользователь просил именно "выбрать и отправить файлы"). После отправки —
// сразу переход в открывшийся чат (openChat), как и ожидал бы пользователь.
