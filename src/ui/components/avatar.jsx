import { useState } from "preact/hooks";
import ImageModal from "./image-modal.jsx";

// Аватар человека или канала: фото, а без него — первая буква имени.
// Вид — .avatar (styles/components/avatar.css), size — шаг шкалы
// (xs, s, m, l, xl); без size размер задаёт раскладка (--avatar-size).
// Буква aria-hidden: имя рядом уже озвучено, буква — не информация.
// preview (по умолчанию да, если есть src) — нажатие открывает большое фото.
// Свой аватар в шапке передаёт preview={false}: там клик открывает меню.
export function initialOf(name) {
	return (name || "?").trim().charAt(0).toUpperCase() || "?";
}

export default function Avatar({ src, name, size, class: extra, preview, onClick }) {
	const [open, setOpen] = useState(false);
	const allowPreview = preview !== false && !!src && !onClick;
	const cls = `avatar${size ? ` avatar--${size}` : ""}${extra ? ` ${extra}` : ""}${allowPreview ? " avatar--preview" : ""}`;

	function handlePreview(e) {
		if (!allowPreview) {
			onClick?.(e);
			return;
		}
		e.preventDefault();
		e.stopPropagation();
		setOpen(true);
	}

	function handleKeyDown(e) {
		if (!allowPreview) return;
		if (e.key !== "Enter" && e.key !== " ") return;
		handlePreview(e);
	}

	if (src) {
		return (
			<>
				<img
					src={src}
					alt=""
					class={cls}
					onClick={allowPreview || onClick ? handlePreview : undefined}
					onKeyDown={allowPreview ? handleKeyDown : undefined}
					tabIndex={allowPreview ? 0 : undefined}
					role={allowPreview ? "button" : undefined}
				/>
				{open && <ImageModal src={src} alt={name || ""} onClose={() => setOpen(false)} />}
			</>
		);
	}
	return (
		<span class={cls} aria-hidden="true">
			{initialOf(name)}
		</span>
	);
}
