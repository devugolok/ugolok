import { useEffect, useRef, useState } from "preact/hooks";
import { EditorState } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { history } from "prosemirror-history";
import { schema } from "./schema.js";
import { fromMdast } from "./from-mdast.js";
import { toMarkdownSource } from "./to-mdast.js";
import { parseRich } from "../../core/markdown/parse.js";
import { postInputRules } from "./input-rules.js";
import { markdownPastePlugin } from "./paste.js";
import { editorKeymap, baseKeymapPlugin } from "./keymap.js";
import PostEditorToolbar from "./toolbar.jsx";
import { currentBlockPlugin } from "./focus.js";
import { TextOutline, readFocusPref, writeFocusPref } from "./quiet-room.jsx";
import { t } from "../signals/i18n.js";

// Пауза перед сборкой Markdown после ввода: на документе в 20–30 тыс. символов сборка и подсчёт
// длины в форме стоили ~30 мс на КАЖДОЕ нажатие (на телефоне в разы больше). Теперь — раз в паузу.
export const SERIALIZE_DELAY_MS = 150;

// onChange(md) — исходник Markdown, с паузой SERIALIZE_DELAY_MS после последней правки.
// handleRef.current.flush() — собрать исходник сейчас (отправка формы, уход) и вернуть его.
// handleRef.current.insertImages([{ src, alt }]) — вставить картинки (узлы image) у курсора.
// onImage — кнопка «Картинка» на панели (форма сама выбирает файл и зовёт insertImages).
// onView — для тестов: получить EditorView (вводить текст, ставить выделение). Экраны его не передают.
// room — редактор в «Тихой комнате» (quiet-room.jsx): null — обычная форма; { wide: false } —
// планшет (панель плавающей полосой внизу); { wide: true } — компьютер (панель колонкой
// слева, справа «Карта текста»). В комнате есть «фокус на абзаце» — остальной текст приглушён.
export default function PostEditor({ initialSource, onChange, heading, onView, handleRef, onImage, room = null }) {
	const hostRef = useRef(null);
	const viewRef = useRef(null);
	const [, forceUpdate] = useState(0);
	const [focus, setFocus] = useState(readFocusPref);
	function toggleFocus() {
		setFocus((on) => {
			writeFocusPref(!on);
			return !on;
		});
		viewRef.current?.focus();
	}
	// onChange родителя может смениться между рендерами — берём всегда свежий.
	const onChangeRef = useRef(onChange);
	onChangeRef.current = onChange;

	useEffect(() => {
		let timer = null;
		let dirty = false;
		let lastSource = null;
		function flush() {
			if (timer) {
				clearTimeout(timer);
				timer = null;
			}
			const view = viewRef.current;
			if (!view) return lastSource ?? "";
			if (!dirty && lastSource !== null) return lastSource;
			dirty = false;
			lastSource = toMarkdownSource(view.state.doc);
			onChangeRef.current?.(lastSource);
			return lastSource;
		}
		const state = EditorState.create({
			doc: fromMdast(parseRich(initialSource ?? "")),
			schema,
			plugins: [history(), postInputRules, markdownPastePlugin, editorKeymap, baseKeymapPlugin, currentBlockPlugin],
		});
		const view = new EditorView(hostRef.current, {
			state,
			// Та же типографика, что у готового поста (components/article.css).
			attributes: { class: "article" },
			dispatchTransaction(tr) {
				const newState = view.state.apply(tr);
				view.updateState(newState);
				if (tr.docChanged) {
					dirty = true;
					if (timer) clearTimeout(timer);
					timer = setTimeout(flush, SERIALIZE_DELAY_MS);
				}
				forceUpdate((n) => n + 1);
			},
		});
		viewRef.current = view;
		function insertImages(list) {
			const v = viewRef.current;
			if (!v || list.length === 0) return;
			const nodes = list.map(({ src, alt }) => schema.nodes.image.create({ src, alt: alt || "", title: null }));
			let tr = v.state.tr;
			for (const node of nodes) tr = tr.replaceSelectionWith(node, false);
			v.dispatch(tr.scrollIntoView());
			v.focus();
		}
		if (handleRef) handleRef.current = { flush, insertImages };
		onView?.(view);
		forceUpdate((n) => n + 1);
		return () => {
			// Ушли с несохранённой паузой — отдать последнее (черновик не теряет хвост ввода).
			if (dirty) flush();
			if (timer) clearTimeout(timer);
			if (handleRef) handleRef.current = null;
			view.destroy();
			viewRef.current = null;
		};
	}, []);

	return (
		<div class={room ? "post-editor-wrap post-editor-wrap--room" : "post-editor-wrap"}>
			{/* editorState — не для чтения, а чтобы панель перерисовывалась на каждую транзакцию:
			    компонент, читающий сигналы (t()), @preact/signals перерисовывает только при смене
			    props, а view — один и тот же объект. Без этого «нажатость» B/I/H и доступность
			    отмены застывали в состоянии на момент открытия формы. */}
			<PostEditorToolbar
				view={viewRef.current}
				editorState={viewRef.current?.state}
				heading={room ? undefined : heading}
				onImage={onImage}
				room={room ? { vertical: !!room.wide, focus, onFocusToggle: toggleFocus } : null}
			/>
			<div class={room && focus ? "post-editor post-editor--focus prose" : "post-editor prose"} ref={hostRef} />
			{room?.wide && viewRef.current && <TextOutline view={viewRef.current} state={viewRef.current.state} />}
			<p class="t-meta">{t("postEditor.syntaxHint")}</p>
		</div>
	);
}
