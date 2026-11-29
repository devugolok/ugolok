import { useMemo, useRef } from "preact/hooks";
import { parseRich, parseLite } from "../../core/markdown/parse.js";
import { toPlainText } from "../../core/markdown/to-plain.js";
import { safeHref } from "../../core/markdown/sanitize.js";
import { splitLinks } from "../../core/markdown/linkify.js";
import { parseAttachmentRef } from "../../core/markdown/attachment-ref.js";
import { RICH_BLOCK_TYPES, RICH_INLINE_TYPES, LITE_BLOCK_TYPES, LITE_INLINE_TYPES } from "../../core/markdown/node-allowlist.js";

function textFallback(node) {
	return toPlainText({ type: "root", children: [node] });
}

// inLink — мы уже внутри ссылки: адрес в её тексте второй раз ссылкой не делаем.
function renderInline(nodes, inlineTypes, keyPrefix, inLink = false, ctx = null) {
	return nodes.map((node, i) => {
		const key = keyPrefix + "-" + i;
		if (node.type === "image") {
			// att:<digest> — своё вложение поста (core/markdown/attachment-ref.js), показывается
			// самим вложением; нет такого вложения — только подпись, без ссылки.
			const digest = parseAttachmentRef(node.url);
			if (digest !== null) {
				const attachment = ctx?.attachments?.find((a) => a.manifestDigest === digest);
				if (!attachment) return node.alt || "";
				return (
					<span key={key} class="md-attachment">
						<AttachmentSlot attachment={attachment} renderRef={ctx.renderRef} />
					</span>
				);
			}
			const href = safeHref(node.url);
			const label = node.alt || node.url || "";
			if (href === null) return label;
			return <a key={key} href={href} target="_blank" rel="noopener noreferrer">{label}</a>;
		}
		if (!inlineTypes.includes(node.type)) return textFallback(node);
		switch (node.type) {
			case "text": {
				if (inLink) return node.value;
				// голые адреса -> ссылки; небезопасная схема отбрасывается так же, как у обычных ссылок (safeHref)
				const parts = splitLinks(node.value);
				if (parts.length === 1 && parts[0].text !== undefined) return node.value;
				return parts.map((part, j) => {
					if (part.text !== undefined) return part.text;
					const href = safeHref(part.href);
					return href === null ? part.label : <a key={`${key}-l${j}`} href={href} target="_blank" rel="noopener noreferrer">{part.label}</a>;
				});
			}
			case "strong":
				return <strong key={key}>{renderInline(node.children, inlineTypes, key, inLink, ctx)}</strong>;
			case "emphasis":
				return <em key={key}>{renderInline(node.children, inlineTypes, key, inLink, ctx)}</em>;
			case "inlineCode":
				return <code key={key} class="md-code-inline">{node.value}</code>;
			case "break":
				return <br key={key} />;
			case "link": {
				const href = safeHref(node.url);
				if (href === null) return textFallback(node);
				return <a key={key} href={href} target="_blank" rel="noopener noreferrer">{renderInline(node.children, inlineTypes, key, true, ctx)}</a>;
			}
			default:
				return textFallback(node);
		}
	});
}

function renderBlock(node, blockTypes, inlineTypes, key, ctx = null) {
	if (!blockTypes.includes(node.type)) {
		return <p key={key}>{textFallback(node)}</p>;
	}
	switch (node.type) {
		case "heading": {
			const Tag = "h" + node.depth;
			return <Tag key={key}>{renderInline(node.children, inlineTypes, key, false, ctx)}</Tag>;
		}
		case "paragraph":
			return <p key={key}>{renderInline(node.children, inlineTypes, key, false, ctx)}</p>;
		case "blockquote":
			return <blockquote key={key}>{node.children.map((c, j) => renderBlock(c, blockTypes, inlineTypes, key + "-" + j, ctx))}</blockquote>;
		case "list": {
			const Tag = node.ordered ? "ol" : "ul";
			return <Tag key={key}>{node.children.map((c, j) => renderBlock(c, blockTypes, inlineTypes, key + "-" + j, ctx))}</Tag>;
		}
		case "listItem":
			return <li key={key}>{node.children.map((c, j) => renderBlock(c, blockTypes, inlineTypes, key + "-" + j, ctx))}</li>;
		case "code":
			return <pre key={key} class="md-code-block"><code>{node.value}</code></pre>;
		case "thematicBreak":
			return <hr key={key} />;
		default:
			return <p key={key}>{textFallback(node)}</p>;
	}
}

// Вложение рисует вызывающий экран (renderAttachment): MarkdownView не тянет за собой медиа.
function AttachmentSlot({ attachment, renderRef }) {
	return renderRef.current?.(attachment) ?? null;
}

function renderSource(source, profile, ctx) {
	const isRich = profile === "rich";
	const blockTypes = isRich ? RICH_BLOCK_TYPES : LITE_BLOCK_TYPES;
	const inlineTypes = isRich ? RICH_INLINE_TYPES : LITE_INLINE_TYPES;
	const tree = isRich ? parseRich(source ?? "") : parseLite(source ?? "");
	return tree.children.map((node, i) => renderBlock(node, blockTypes, inlineTypes, "b-" + i, ctx));
}

// Разбор и построение дерева — только при смене текста, профиля или вложений, а не на каждую
// перерисовку родителя (лента чата перерисовывается на каждое нажатие в поле ввода).
// attachments + renderAttachment — картинки внутри текста поста (![..](att:<digest>)).
// variant="article" — типографика статьи (components/article.css) вместо компактной .md-view
// комментариев и чата: только текст поста на его странице.
export default function MarkdownView({ source, profile = "lite", attachments = null, renderAttachment = null, variant = null }) {
	const renderRef = useRef(renderAttachment);
	renderRef.current = renderAttachment;
	const blocks = useMemo(() => renderSource(source, profile, attachments && renderAttachment ? { attachments, renderRef } : null), [source, profile, attachments, !!renderAttachment]);
	return <div class={variant === "article" ? "article prose" : "md-view prose"}>{blocks}</div>;
}
