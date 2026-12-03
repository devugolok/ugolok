// Текст поля ввода чата и его черновик. Вынесено из chat-window.jsx (2026-10-22), поведение прежнее.
import { useState, useEffect, useRef } from "preact/hooks";
import { useDebouncedSave } from "../../hooks/use-debounced-save.js";
import { publish } from "../../signals/transport.js";
import { saveChatDraftAction } from "../../signals/chats.js";
import { getDraft } from "../../../domain/messaging/drafts.js";

export function useChatDraft({ ownerPubkey, privKey, dbKey, contactPubkey }) {
	const [text, setText] = useState("");
	// Черновик — с задержкой 1 с; при уходе из чата отложенное сохраняется, а не теряется.
	const draftSave = useDebouncedSave(1000);
	// Найдено живым E2E-прогоном (мультиаккаунт, не гипотеза): асинхронная загрузка
	// черновика при монтировании МОЖЕТ резолвиться ПОСЛЕ того, как пользователь уже начал
	// печатать — тогда setText(draft) стирает уже введённый текст. В обычном человеческом
	// использовании это маловероятно (БД быстрее печати), но не гарантировано. Как только
	// пользователь хоть раз редактировал текст — асинхронная загрузка черновика больше не
	// имеет права его перезаписывать. Сбрасывается при смене contactPubkey (новый чат).
	const userEditedRef = useRef(false);

	// ОТДЕЛЬНО от загрузки окна сообщений (найдено живым тестированием, не домысел):
	// черновик подтягивается ТОЛЬКО при смене контакта, не на каждый messagingActivity —
	// иначе входящее сообщение фоном стирало бы уже вводимый (ещё не сохранённый) текст
	// пользователя, перезаписывая его последним ЗАСОХРАНЁННЫМ черновиком.
	useEffect(() => {
		userEditedRef.current = false;
		let cancelled = false;
		getDraft(ownerPubkey, dbKey, contactPubkey).then((draft) => {
			if (!cancelled && !userEditedRef.current) setText(draft);
		});
		return () => {
			cancelled = true;
		};
	}, [ownerPubkey, contactPubkey]);

	// Черновик не сохраняется на КАЖДОЕ нажатие клавиши (лишняя публикация kind 30071) —
	// debounce 1с. При смене чата/размонтировании отложенное сохранение ВЫПОЛНЯЕТСЯ сразу —
	// замыкание помнит свой contactPubkey, так что черновик уходит именно в тот чат, где набран
	// (раньше таймер снимался и последние набранные символы пропадали).
	useEffect(() => {
		return () => draftSave.flush();
	}, [contactPubkey]);

	// Markdown-этап D — извлечено из handleTextInput, чтобы панель форматирования
	// (программная вставка, не пользовательский onInput-event) шла тем же путём
	// (черновик обязан сохраняться и после вставки разметки кнопкой).
	function applyTextChange(value) {
		userEditedRef.current = true;
		setText(value);
		draftSave.schedule(() => {
			saveChatDraftAction(ownerPubkey, privKey, dbKey, contactPubkey, value, publish).catch(() => {});
		});
	}

	return { text, setText, applyTextChange, draftSave };
}
