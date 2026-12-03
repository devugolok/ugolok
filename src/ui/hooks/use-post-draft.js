// Черновик формы поста (новый пост / правка) — тот же принцип, что useChatDraft:
// сохранение с паузой 1 с, при уходе из формы отложенное сохраняется, загрузка черновика
// не перетирает то, что пользователь уже успел изменить. Видимого интерфейса нет: форма
// просто открывается с восстановленным текстом и заголовком.
//
// base — исходное содержимое формы ({text, title}); если пользователь вернул всё как было,
// черновик удаляется, а не хранится копией. discard() — опубликовано или «Отмена»: черновик
// стирается, и всё, что редактор успеет прислать при закрытии формы, уже не сохраняется.
import { useState, useEffect, useRef } from "preact/hooks";
import { useDebouncedSave } from "./use-debounced-save.js";
import { getPostDraft, savePostDraft, clearPostDraft } from "../../domain/content/post-drafts.js";

export const POST_DRAFT_SAVE_DELAY_MS = 1000;

export function usePostDraft({ ownerPubkey, dbKey, draftKey, base, onRestore, privKey, publish }) {
	const sync = privKey && dbKey && publish ? { privKey, dbKey, publish } : null;
	const saver = useDebouncedSave(POST_DRAFT_SAVE_DELAY_MS);
	const userEditedRef = useRef(false);
	const discardedRef = useRef(false);
	const currentRef = useRef({ text: base.text, title: base.title });
	const onRestoreRef = useRef(onRestore);
	onRestoreRef.current = onRestore;
	const [restoredAt, setRestoredAt] = useState(0);

	useEffect(() => {
		let cancelled = false;
		getPostDraft(ownerPubkey, dbKey, draftKey)
			.then((draft) => {
				if (cancelled || !draft || userEditedRef.current || discardedRef.current) return;
				if (draft.text === base.text && draft.title === base.title) return;
				currentRef.current = { text: draft.text, title: draft.title };
				onRestoreRef.current(draft);
				setRestoredAt(Date.now());
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [ownerPubkey, draftKey]);

	function change(patch) {
		if (discardedRef.current) return;
		userEditedRef.current = true;
		currentRef.current = { ...currentRef.current, ...patch };
		const snapshot = currentRef.current;
		saver.schedule(() => {
			const same = snapshot.text === base.text && snapshot.title === base.title;
			const op = same ? clearPostDraft(ownerPubkey, draftKey, sync) : savePostDraft(ownerPubkey, dbKey, draftKey, snapshot, Date.now(), sync);
			op.catch(() => {});
		});
	}

	function discard() {
		discardedRef.current = true;
		saver.cancel();
		return clearPostDraft(ownerPubkey, draftKey, sync).catch(() => {});
	}

	return { change, discard, restoredAt };
}
