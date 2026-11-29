// Автомат проталкивания исходящей очереди (docs/fsm.md). Сами записи лежат в IndexedDB
// (core/store/outbox.js: попытки, паузы, MAX_ATTEMPTS); здесь — когда их проталкивать:
//   idle                    ничего не делаем
//   sending                 идёт проход drain()
//   waiting-for-connection  проход нужен, но связи (или издателя) нет — ждём LINK_UP
// DRAIN — просьба протолкнуть (таймер 30 с, сразу после входа, «связь вернулась»).
// LINK_UP — пул сообщил «connected». Проход без связи больше не тратит попытки отправки:
// раньше таймер гонял drain и при оборванной связи, и каждая запись получала +1 попытку.
// Повторный DRAIN во время прохода — ignore: drain() и раньше склеивал параллельные вызовы.
// STOP — сброс сеанса; поздний DONE старого прохода (другое поколение) — ignore.
// DRAIN: нужна связь и издатель. LINK_UP сам — доказательство связи, нужен только издатель.
const canSend = (ctx) => ctx.canSend();
const hasPublisher = (ctx) => ctx.hasPublisher();
const sameGen = (ctx, p) => p.gen === ctx.gen;
const startPass = (ctx, _p, m) => {
	const gen = ctx.gen;
	let pass;
	try {
		pass = ctx.drain();
	} catch {
		pass = null;
	}
	Promise.resolve(pass)
		.catch(() => {})
		.then(() => m.send("DONE", { gen }));
};

export const OUTBOX_MACHINE = {
	id: "outbox",
	initial: "idle",
	on: { STOP: { target: "idle", action: (ctx) => (ctx.gen += 1) } },
	states: {
		idle: {
			on: { DRAIN: [{ target: "sending", guard: canSend }, { target: "waiting-for-connection" }], LINK_UP: { target: "sending", guard: hasPublisher } },
			ignore: ["DONE"],
		},
		"waiting-for-connection": {
			on: { LINK_UP: { target: "sending", guard: hasPublisher }, DRAIN: { target: "sending", guard: canSend } },
			ignore: ["DONE"],
		},
		sending: {
			entry: startPass,
			on: { DONE: { target: "idle", guard: sameGen } },
			ignore: ["DRAIN", "LINK_UP"],
		},
	},
};
