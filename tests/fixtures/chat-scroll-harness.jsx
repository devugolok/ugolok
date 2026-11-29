// Стенд прокрутки: тот же хук и те же стили, что экран чата.
// Картинки — пустые блоки заданной высоты, байты не качаются и не декодируются.
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { useChatFollow } from "../../src/ui/screens/chat/use-chat-follow.js";
import { useMessageSlice } from "../../src/ui/screens/chat/use-message-slice.js";
import { scrollJumpBehavior } from "../../src/core/sync/chat-scroll-model.js";
import { setLocale, tPlural } from "../../src/ui/signals/i18n.js";
import MessageBubble from "../../src/ui/components/message-bubble.jsx";
import "../../src/styles/index.css";

setLocale("ru");

const params = new URLSearchParams(location.search);
const initialN = Number(params.get("n") || 100);
const real = params.get("real") === "1";
const media = params.get("media") === "1";

const longTasks = [];
try {
	const obs = new PerformanceObserver((list) => {
		for (const entry of list.getEntries()) longTasks.push(Math.round(entry.duration * 10) / 10);
	});
	obs.observe({ type: "longtask", buffered: true });
} catch {
	// longtask есть не во всех браузерах
}

function make(start, count) {
	const out = [];
	for (let i = 0; i < count; i++) {
		const n = start + i;
		const kind = n % 7;
		let box = 0;
		if (media) {
			if (kind === 2) box = 80 + (n % 5) * 40;
			if (kind === 3) box = 180;
			if (kind === 4) box = 48;
			if (kind === 5) box = 36;
		}
		out.push({
			lamportTs: n,
			msgId: `m${n}`,
			id: `e${n}`,
			senderPubkey: n % 2 ? "bob" : "alice",
			text: kind === 1 ? "длинное сообщение ".repeat(12) : `сообщение ${n}`,
			status: "sent",
			sentAt: 1_700_000_000 + n,
			box,
		});
	}
	return out;
}

function Thread({ seed, count }) {
	const [messages, setMessages] = useState(() => make(seed, count));
	const [grown, setGrown] = useState({});
	const follow = useChatFollow(messages);
	const slice = useMessageSlice(messages, follow.bottomRef, follow.stickIfFollowing, follow.restorePin, follow.scrollIsOwn);
	window.__count = messages.length;
	window.__slice = { start: slice.start, end: slice.end, top: Math.round(slice.topPx), bottom: Math.round(slice.bottomPx) };

	window.__chat = {
		append(n = 1) {
			setMessages((prev) => [...prev, ...make(prev[prev.length - 1].lamportTs + 1, n)]);
		},
		prepend(n = 40) {
			follow.preparePrepend();
			setMessages((prev) => [...make(prev[0].lamportTs - n, n), ...prev]);
		},
		sendOwn() {
			follow.requestStick();
			setMessages((prev) => [...prev, ...make(prev[prev.length - 1].lamportTs + 1, 1)]);
		},
		grow(id, px) {
			setGrown((prev) => ({ ...prev, [id]: (prev[id] || 0) + px }));
		},
		jump: follow.jumpToLatest,
		get newCount() {
			return follow.newCount;
		},
	};
	window.__scrollJumpBehavior = scrollJumpBehavior;
	window.__longTasks = longTasks;

	useEffect(() => {
		window.__ready = true;
	}, []);

	const shown = messages.slice(slice.start, slice.end);
	return (
		<div class="message-list stack">
			{slice.topPx > 0 && <div class="message-slice-pad" style={{ blockSize: `${slice.topPx}px` }} aria-hidden="true" />}
			<div class="message-slice stack">
				{shown.map((message) =>
					real ? (
						<MessageBubble
							key={message.msgId}
							message={message}
							isOwn={message.senderPubkey === "alice"}
							myPubkey="alice"
							onDeleteForMe={() => {}}
							onReply={() => {}}
							onReact={() => {}}
						/>
					) : (
						<div key={message.msgId} class="message-bubble msg stack box" data-msg-id={message.msgId} style={{ "--pad": "var(--space-2xs)" }}>
							<p>{message.text}</p>
							{message.box ? <div class="media-ph" style={{ blockSize: `${message.box + (grown[message.msgId] || 0)}px` }} /> : null}
						</div>
					),
				)}
			</div>
			{slice.bottomPx > 0 && <div class="message-slice-pad" style={{ blockSize: `${slice.bottomPx}px` }} aria-hidden="true" />}
			{follow.newCount > 0 && (
				<button type="button" class="chat-jump" onClick={follow.jumpToLatest}>
					{tPlural("chat.window.newMessages", follow.newCount)}
				</button>
			)}
			<div ref={follow.bottomRef} />
		</div>
	);
}

function App() {
	const [chatKey, setChatKey] = useState(0);
	const [composer, setComposer] = useState(0);
	window.__chatSwitch = () => {
		window.__ready = false;
		setChatKey((key) => key + 1);
	};
	window.__setComposer = setComposer;
	return (
		<div class="harness">
			<div class="content-wrapper scroller">
				<Thread key={chatKey} seed={chatKey === 0 ? 1 : 10_000} count={chatKey === 0 ? initialN : 30} />
			</div>
			<div style={{ blockSize: `${composer}px`, flex: "0 0 auto" }} />
		</div>
	);
}

const started = performance.now();
render(<App />, document.getElementById("app"));
requestAnimationFrame(() => {
	window.__paintMs = Math.round((performance.now() - started) * 10) / 10;
});
