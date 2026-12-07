// Список чатов: строки с непрочитанным и временем, «Написать».
import { useState, useEffect, useRef } from "preact/hooks";
import { personLabel } from "../../person-label.js";
import { ensureConnected, publish, fetchProfiles, fetchDeviceKeyPackages, refreshGroupMessageSubscription, refreshLiveProfileSubscription } from "../../signals/transport.js";
import { openChat } from "../../signals/place.js";
import { contacts, profiles, refreshProfiles } from "../../signals/contacts.js";
import IconPencil from "../../icons/pencil.jsx";
import IconTrash from "../../icons/trash.jsx";
import DeleteChatDialog from "../../components/delete-chat-dialog.jsx";
import { ContactIdentity } from "../contacts.jsx";
import { messagingActivity, listChatPartners, deviceJoinPending, deleteChatForeverAction, restartInboxConversationAction } from "../../signals/chats.js";
import { refreshInboxRequests, acceptInboxRequestAction, rejectInboxRequestAction } from "../../signals/inbox.js";
import { getUnreadCount } from "../../../domain/messaging/read-status.js";
import { listConversations, latestMessagePreview } from "../../../domain/messaging/chat-activity.js";
import Screen from "../../components/screen.jsx";
import Avatar from "../../components/avatar.jsx";
import { t, errorMessage, currentLocale } from "../../signals/i18n.js";
import { formatInLocalZone } from "../../format-clock.js";
import FavStar, { pinnedIds } from "../../components/fav-star.jsx";
import { sortPinnedFirst } from "../../pinned-order.js";

function formatRowTime(ms) {
	const now = new Date();
	const d = new Date(ms);
	const startOfDay = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
	const days = Math.round((startOfDay(now) - startOfDay(d)) / 86400000);
	const locale = currentLocale.value;
	if (days <= 0) return formatInLocalZone(ms, locale, { hour: "2-digit", minute: "2-digit" });
	if (days < 7) return formatInLocalZone(ms, locale, { weekday: "short" });
	return formatInLocalZone(ms, locale, { day: "numeric", month: "short" });
}

export default function ChatList({ ownerPubkey, privKey, dbKey, onCompose }) {
	const [chatPartners, setChatPartners] = useState([]);
	const [inboxList, setInboxList] = useState([]);
	const [unreadByPartner, setUnreadByPartner] = useState({});
	const [lastAtByPartner, setLastAtByPartner] = useState({});
	const [previewByPartner, setPreviewByPartner] = useState({});
	const [listError, setListError] = useState("");
	const [rejoining, setRejoining] = useState(false);
	// Ошибка «Принять» живёт на строке заявки, а не одной строкой над списком:
	// иначе клик выглядит как «ничего не произошло», а сырой текст легко не заметить.
	const [rowError, setRowError] = useState({});
	const [busy, setBusy] = useState(false);
	const busyRef = useRef(false);
	// Диалог «Удалить переписку» — {pubkey, name} или null.
	const [deleteTarget, setDeleteTarget] = useState(null);

	// Находка 2 (CONTRACTS.md, этап 27): messagingActivity — диспетчер transport.js
	// работает вне React re-render, этот сигнал сообщает "что-то изменилось".
	useEffect(() => {
		let cancelled = false;
		async function refresh() {
			try {
				const partners = await listChatPartners(ownerPubkey, dbKey);
				const inbox = await refreshInboxRequests(ownerPubkey, dbKey);
				const unread = {};
				const previews = {};
				for (const partnerPubkey of partners) {
					unread[partnerPubkey] = await getUnreadCount(ownerPubkey, partnerPubkey);
					previews[partnerPubkey] = await latestMessagePreview(ownerPubkey, dbKey, partnerPubkey);
				}
				// Время последней активности — только для подписи и порядка строк.
				const lastAt = {};
				for (const c of await listConversations(ownerPubkey, dbKey)) lastAt[c.chatId] = c.lastAt;
				if (cancelled) return;
				setLastAtByPartner(lastAt);
				setPreviewByPartner(previews);
				setChatPartners(partners);
				setInboxList(inbox);
				setRejoining(await deviceJoinPending(ownerPubkey, dbKey, partners));
				setUnreadByPartner(unread);
				const allPubkeys = [...partners, ...inbox.map((r) => r.senderPubkey)];
				if (allPubkeys.length > 0) {
					// Найденный баг (пользователь, аватар собеседника без контакта не
					// подгружался): fetchProfiles бросает "нет активного соединения", если
					// вызвана раньше ensureConnected. Комментарий над ChatList всегда
					// обещал, что этот вызов идемпотентен и безопасен отсюда — но сам вызов
					// тут отсутствовал, а эффект Chat() (родителя), который реально
					// подключается, коммитится ПОСЛЕ дочернего ChatList (React/Preact
					// гарантируют порядок "снизу вверх" для useEffect на монтировании) —
					// то есть на первом заходе (минуя "Контакты") fetchProfiles ГАРАНТИРОВАННО
					// падал и профиль (в т.ч. аватар) собеседника без контакта, для которого
					// это единственный шанс подгрузиться (нет постоянной live-подписки,
					// см. refreshLiveProfileSubscription — она перечисляет только contacts),
					// не подтягивался вообще, пока не прилетит новое сообщение от него.
					try {
						await ensureConnected(ownerPubkey, privKey, dbKey);
						// Найденный баг (пользователь): ensureProfilesFetched никогда не обновляла
						// уже закэшированное био/имя — refreshProfiles безусловно перезаписывает.
						await refreshProfiles(allPubkeys, fetchProfiles);
					} catch {
						// Офлайн/сеть недоступна — список чатов всё равно показываем по уже
						// загруженным локальным данным, профили подтянутся при следующем
						// срабатывании эффекта (messagingActivity/повторное открытие экрана).
					}
				}
			} catch (err) {
				if (!cancelled) setListError(errorMessage(err));
			}
		}
		refresh();
		return () => {
			cancelled = true;
		};
	}, [ownerPubkey, messagingActivity.value]);

	async function runAction(fn) {
		if (busyRef.current) return;
		busyRef.current = true;
		setListError("");
		setBusy(true);
		try {
			await fn();
		} catch (err) {
			setListError(errorMessage(err));
		} finally {
			busyRef.current = false;
			setBusy(false);
		}
	}

	function handleAccept(senderPubkey) {
		return runAction(async () => {
			setRowError((prev) => ({ ...prev, [senderPubkey]: "" }));
			try {
				await acceptInboxRequestAction(ownerPubkey, privKey, dbKey, senderPubkey, refreshGroupMessageSubscription, publish);
			} catch (err) {
				// На строке, не общей плашкой: общая очищается следующим
				// обновлением списка и клик снова выглядит пустым.
				setRowError((prev) => ({ ...prev, [senderPubkey]: errorMessage(err) }));
			}
		});
	}

	// Своё приглашение на текущий ключ собеседника. Заявка снимается внутри
	// действия только после успеха — здесь лишь открываем получившийся чат.
	function handleStartOver(senderPubkey) {
		return runAction(async () => {
			setRowError((prev) => ({ ...prev, [senderPubkey]: "" }));
			try {
				await restartInboxConversationAction(ownerPubkey, privKey, dbKey, senderPubkey, publish, fetchDeviceKeyPackages, refreshGroupMessageSubscription);
				setInboxList((prev) => prev.filter((r) => r.senderPubkey !== senderPubkey));
				openChat(senderPubkey);
			} catch (err) {
				setRowError((prev) => ({ ...prev, [senderPubkey]: errorMessage(err) }));
			}
		});
	}

	// Переписка исчезает из списка на этом устройстве насовсем (надгробие, см.
	// chat-delete.js), даже если контакт уже удалён или аккаунт собеседника мёртв.
	function handleDeleteChat() {
		const { pubkey } = deleteTarget;
		setDeleteTarget(null);
		return runAction(async () => {
			await deleteChatForeverAction(ownerPubkey, privKey, dbKey, pubkey, publish, refreshGroupMessageSubscription);
			setChatPartners((prev) => prev.filter((pk) => pk !== pubkey));
		});
	}

	function handleReject(senderPubkey) {
		return runAction(async () => {
			await rejectInboxRequestAction(ownerPubkey, senderPubkey, { dbKey, privKey, publish });
			setInboxList((prev) => prev.filter((r) => r.senderPubkey !== senderPubkey));
		});
	}

	// Пользователь: заголовки-секции "Входящие"/"Чаты" и заглушка "Нет новых
	// запросов..." — лишний визуальный шум с огромными отступами между собой;
	// остаётся только сам список (принять/отклонить для заявок незнакомцев —
	// функционал сохранён, просто без подписи-секции, когда заявок нет —
	// секция схлопывается целиком, а не показывает пустую заглушку).
	const totalUnread = Object.values(unreadByPartner).reduce((sum, n) => sum + n, 0);

	return (
		<Screen
			title={t("shell.navChats")}
			actions={
				<button class="btn btn--primary screen-cta" type="button" onClick={onCompose}>
					<IconPencil /> {t("chat.list.composeButton")}
				</button>
			}
			feed
		>
			<div class="stack" style={{ "--gap": "var(--space-l)" }}>
			{/* "Соединение: ..." переехало в постоянную панель под главным меню
			    (app.jsx, ConnectionStatusPanel) — видна на любом экране (пользователь,
			    item 4). */}
			{listError && (
				<p role="alert" style={{ color: "var(--bad)" }}>
					{listError}
				</p>
			)}
			{rejoining && <p class="empty-note">{t("chat.list.rejoining")}</p>}

			{inboxList.length > 0 && (
				<section class="stack" aria-label={t("chat.list.inboxHeading", { count: inboxList.length })} style={{ "--gap": "var(--space-s)" }}>
					<ul role="list" class="inbox-list">
						{inboxList.map((req) => {
							const note = rowError[req.senderPubkey] || (req.unreadable ? t("errors.welcomeForRetiredKey") : "");
							return (
							<li key={req.senderPubkey} class="inbox-row">
								<ContactIdentity pubkey={req.senderPubkey} onClick={() => openChat(req.senderPubkey)} />
								<div class="inbox-row__actions">
									<button type="button" class="btn btn--secondary" disabled={busy} onClick={() => handleAccept(req.senderPubkey)}>
										{t("contacts.acceptButton")}
									</button>
									<button type="button" class="btn btn--secondary" disabled={busy} onClick={() => handleStartOver(req.senderPubkey)}>
										{t("chat.list.startOver")}
									</button>
									<button type="button" class="btn btn--quiet" disabled={busy} onClick={() => handleReject(req.senderPubkey)}>
										{t("contacts.rejectButton")}
									</button>
								</div>
								{note && (
									<p class="inbox-row__note" role="alert">
										{note}
									</p>
								)}
							</li>
							);
						})}
					</ul>
				</section>
			)}

			<section class="stack" aria-label={t("chat.list.chatsHeading", { count: chatPartners.length })} style={{ "--gap": "var(--space-s)" }}>
				{chatPartners.length === 0 ? (
					<p class="empty-note">{t("chat.list.noChatsYet", { contactsLabel: t("nav.contacts") })}</p>
				) : (
					<ul role="list" class="list chat-list">
						{sortPinnedFirst(
							chatPartners,
							pinnedIds("person"),
							(pubkey) => pubkey,
							(a, b) => (lastAtByPartner[b] ?? 0) - (lastAtByPartner[a] ?? 0),
						).map((pubkey) => {
								const profile = profiles.value[pubkey];
								const name = personLabel(pubkey, profile).text;
								const unread = unreadByPartner[pubkey] ?? 0;
								const preview = previewByPartner[pubkey];
								const previewText = preview?.text || (preview?.attachment ? t("message.replyAttachment") : "");
								return (
									<li key={pubkey} class="chat-list__item">
										<div class="list-row">
											<Avatar src={profile?.picture} name={name} size="xl" class="list-row__lead" />
											<span class="list-row__main">
												<span class="list-row__head">
													<button type="button" class="list-row__title list-row__open" onClick={() => openChat(pubkey)} aria-label={t("contacts.openChatAria", { name })}>
														{name}
													</button>
													<FavStar kind="person" id={pubkey} name={name} />
												</span>
												{previewText && <span class="list-row__text">{previewText}</span>}
											</span>
											<span class="list-row__side">
												{lastAtByPartner[pubkey] != null && <time class="list-row__time">{formatRowTime(lastAtByPartner[pubkey] * 1000)}</time>}
												{unread > 0 && (
													<span class="badge" aria-label={t("chat.list.unreadAria", { count: unread })}>
														{unread}
													</span>
												)}
											</span>
										</div>
										<button
											type="button"
											class="chat-list__delete"
											disabled={busy}
											onClick={() => setDeleteTarget({ pubkey, name })}
											aria-label={t("chat.list.deleteAria", { name })}
											title={t("chat.list.deleteAria", { name })}
										>
											<IconTrash />
										</button>
									</li>
								);
							})}
					</ul>
				)}
			</section>
			</div>
			{deleteTarget && <DeleteChatDialog name={deleteTarget.name} busy={busy} onCancel={() => setDeleteTarget(null)} onConfirm={handleDeleteChat} />}
		</Screen>
	);
}
