// Комментарий канала, вариант «Нить»: шапка одной строкой (аватар, имя, «автор», время), текст без пузыря,
// подвал «Ответить» + сердечко. Сердечко — моя реакция ❤️: контур/заливка по данным, нажатие ставит/снимает.
import { describe, test, expect, vi } from "vitest";
import { render, fireEvent } from "@testing-library/preact";
import CommentNode from "../../src/ui/components/comment-node.jsx";
import { REACTION_IDS } from "../../src/domain/content/emoji-pack.js";
import { emojiIdToChannelReaction } from "../../src/domain/content/reactions.js";

const ME = "a".repeat(64);
const BOB = "b".repeat(64);
const EVE = "e".repeat(64);

const comment = (over) => ({ id: "c1", authorPubkey: BOB, text: "Привет, **мир**", attachments: [], createdAt: 1_700_000_000, replies: [], ...over });

function renderNode({ reactions, canReact = true, canComment = true, reactionError = null, ...over } = {}) {
	const onToggleReaction = vi.fn();
	const map = new Map(reactions ? [["c1", reactions]] : []);
	const utils = render(
		<ul class="cmt-list">
			<CommentNode
				comment={comment(over)}
				canComment={canComment}
				canReact={canReact}
				ownerPubkey={ME}
				channelId="ch"
				channelOwnerPubkey={ME}
				postId="p1"
				postAuthorPubkey={BOB}
				limiter={{ tryAction: () => true }}
				onChanged={() => {}}
				reactionMapByTarget={map}
				onToggleReaction={onToggleReaction}
				reactionError={reactionError}
			/>
		</ul>,
	);
	return { ...utils, onToggleReaction };
}

describe("CommentNode «Нить»", () => {
	test("без пузыря: шапка (аватар xs, имя, «автор», время), текст отдельным блоком, подвал", () => {
		const { container } = renderNode();
		expect(container.querySelector(".message-bubble")).toBeNull();
		const head = container.querySelector(".cmt__box > header.cmt__head");
		expect(head.querySelector(".avatar.avatar--xs")).not.toBeNull();
		expect(head.querySelector(".cmt__name")).not.toBeNull();
		expect(head.querySelector(".cmt__op")).not.toBeNull(); // BOB — автор записи
		expect(head.querySelector("time.cmt__time").getAttribute("datetime")).toBe(new Date(1_700_000_000_000).toISOString());
		const body = container.querySelector(".cmt__box > .cmt__body");
		expect(body.dataset.msgId).toBe("c1");
		expect(body.querySelector("strong").textContent).toBe("мир");
		const foot = container.querySelector(".cmt__box > footer.cmt__foot");
		expect(foot.querySelector(".cmt__reply")).not.toBeNull();
		expect(foot.querySelector(".cmt__like")).not.toBeNull();
	});

	test("сердечко: моего ❤️ нет — контур, нажатие ставит ❤️", () => {
		const { container, onToggleReaction } = renderNode({ reactions: { [EVE]: { id: "heart", ts: 1 } } });
		const like = container.querySelector(".cmt__like");
		expect(like.getAttribute("aria-pressed")).toBe("false");
		expect(like.classList.contains("is-liked")).toBe(false);
		expect(like.querySelector(".cmt__count").textContent).toBe("1");
		fireEvent.click(like);
		expect(onToggleReaction).toHaveBeenCalledWith("comment", "c1", "p1", "❤️");
	});

	test("сердечко: моё ❤️ стоит — залито (is-liked), нажатие снимает (null)", () => {
		const { container, onToggleReaction } = renderNode({ reactions: { [ME]: { id: "heart", ts: 2 }, [EVE]: { id: "heart", ts: 1 } } });
		const like = container.querySelector(".cmt__like");
		expect(like.getAttribute("aria-pressed")).toBe("true");
		expect(like.classList.contains("is-liked")).toBe(true);
		expect(like.querySelector(".cmt__count").textContent).toBe("2");
		fireEvent.click(like);
		expect(onToggleReaction).toHaveBeenCalledWith("comment", "c1", "p1", null);
	});

	test("чужие не-❤️ реакции видны чипами рядом; без счётчика при нуле сердечек", () => {
		const { container } = renderNode({ reactions: { [EVE]: { id: "thumbs-up", ts: 1 } } });
		expect(container.querySelector(".cmt__like .cmt__count")).toBeNull();
		expect(container.querySelectorAll(".cmt__chip")).toHaveLength(1);
	});

	test("«Ответить» открывает форму ответа под комментарием", () => {
		const { container } = renderNode();
		expect(container.querySelector(".cmt-reply-form")).toBeNull();
		fireEvent.click(container.querySelector(".cmt__reply"));
		expect(container.querySelector(".cmt__reply").getAttribute("aria-expanded")).toBe("true");
		expect(container.querySelector(".cmt-reply-form textarea")).not.toBeNull();
	});

	test("ответы — вложенный список .cmt-list--replies", () => {
		const { container } = renderNode({ replies: [comment({ id: "c2", authorPubkey: EVE, text: "ответ" })] });
		const nested = container.querySelector("li#comment-c1 > ul.cmt-list--replies > li#comment-c2");
		expect(nested).not.toBeNull();
	});

	test("подвал по порядку: «Ответить» · сердечко · смайлик-пикер · чипы · «⋯»", () => {
		const { container } = renderNode({ reactions: { [EVE]: { id: "thumbs-up", ts: 1 } } });
		const order = [...container.querySelector(".cmt__foot").children].map((el) =>
			el.matches(".menu") ? (el.querySelector("summary.cmt__react") ? "react" : "more") : el.classList.contains("cmt__reply") ? "reply" : el.classList.contains("cmt__like") ? "like" : "chip",
		);
		expect(order).toEqual(["reply", "like", "react", "chip", "more"]);
	});

	test("смайлик открывает пикер всех реакций; выбор ставит реакцию канала", () => {
		const { container, onToggleReaction } = renderNode();
		const pick = container.querySelectorAll(".cmt__foot .reaction-picker-pop button");
		expect(pick).toHaveLength(REACTION_IDS.length);
		const id = REACTION_IDS.find((x) => x !== "heart");
		fireEvent.click([...pick].find((b) => b.getAttribute("aria-label") === id.replace(/-/g, " ")));
		expect(onToggleReaction).toHaveBeenCalledWith("comment", "c1", "p1", emojiIdToChannelReaction(id));
	});

	test("в пикере моя реакция отмечена, повторный выбор снимает её", () => {
		const id = REACTION_IDS.find((x) => x !== "heart");
		const { container, onToggleReaction } = renderNode({ reactions: { [ME]: { id, ts: 1 } } });
		const mine = container.querySelector(`.reaction-picker-pop button[aria-pressed="true"]`);
		expect(mine.getAttribute("aria-label")).toBe(id.replace(/-/g, " "));
		expect(container.querySelector(".cmt__like").getAttribute("aria-pressed")).toBe("false");
		fireEvent.click(mine);
		expect(onToggleReaction).toHaveBeenCalledWith("comment", "c1", "p1", null);
	});

	test("ошибка реакции (лимитер) — под подвалом своего комментария, не у соседей", () => {
		const { container } = renderNode({
			replies: [comment({ id: "c2", authorPubkey: EVE, text: "ответ" })],
			reactionError: { targetId: "c2", message: "Слишком быстро" },
		});
		expect(container.querySelector("#comment-c1 > .cmt__box > .cmt__error")).toBeNull();
		const err = container.querySelector("#comment-c2 > .cmt__box > footer.cmt__foot + p.cmt__error[role=alert]");
		expect(err.textContent).toBe("Слишком быстро");
	});

	test("читатель без права реагировать: «Ответить» нет, сердечко только со счётчиком и неактивно", () => {
		const { container } = renderNode({ canReact: false, canComment: false, reactions: { [EVE]: { id: "heart", ts: 1 } } });
		expect(container.querySelector(".cmt__react")).toBeNull();
		expect(container.querySelector(".cmt__reply")).toBeNull();
		expect(container.querySelector(".cmt__like").disabled).toBe(true);
	});
});
