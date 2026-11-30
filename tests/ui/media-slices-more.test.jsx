import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { fireEvent, render } from "@testing-library/preact";
import MediaSlices from "../../src/ui/components/media/media-slices.jsx";
import { setLocale, t } from "../../src/ui/signals/i18n.js";

describe("файлы: меню «Ещё» не режется полосой", () => {
	const originalRect = HTMLElement.prototype.getBoundingClientRect;
	const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
	const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
	const originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
	const originalScrollWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollWidth");
	const originalScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");

	beforeEach(() => {
		setLocale("ru");
		Object.defineProperty(HTMLElement.prototype, "clientWidth", {
			configurable: true,
			get() {
				if (this.classList?.contains("screen-tools__scroll")) return 96;
				return 80;
			},
		});
		for (const [name, value] of [
			["offsetWidth", 176],
			["offsetHeight", 120],
			["scrollWidth", 176],
			["scrollHeight", 120],
		]) {
			Object.defineProperty(HTMLElement.prototype, name, {
				configurable: true,
				get() {
					return value;
				},
			});
		}
		HTMLElement.prototype.getBoundingClientRect = function () {
			const more = this.hasAttribute("data-slice-more");
			const w = more ? 48 : 80;
			return {
				x: 8,
				y: 8,
				top: 8,
				left: 8,
				bottom: 40,
				right: 8 + w,
				width: w,
				height: 32,
				toJSON() {},
			};
		};
	});

	afterEach(() => {
		HTMLElement.prototype.getBoundingClientRect = originalRect;
		const restore = [
			["clientWidth", originalClientWidth],
			["offsetWidth", originalOffsetWidth],
			["offsetHeight", originalOffsetHeight],
			["scrollWidth", originalScrollWidth],
			["scrollHeight", originalScrollHeight],
		];
		for (const [name, desc] of restore) {
			if (desc) Object.defineProperty(HTMLElement.prototype, name, desc);
			else delete HTMLElement.prototype[name];
		}
		for (const el of document.querySelectorAll(".menu-pop")) {
			if (el.parentNode === document.body) el.remove();
		}
	});

	test("открытое «Ещё» переезжает на document.body поверх overflow полосы", () => {
		const { container } = render(
			<div class="screen-tools">
				<div class="screen-tools__scroll">
					<MediaSlices
						fit
						counts={{ all: 9, image: 3, video: 2, audio: 2, other: 2 }}
						active="all"
						onSelect={() => {}}
					/>
				</div>
			</div>,
		);
		const more = container.querySelector("[data-slice-more]");
		expect(more).toBeTruthy();
		expect(more.hidden).toBe(false);
		const pop = more.querySelector(".menu-pop");
		expect(pop).toBeTruthy();
		expect(pop.parentElement).toBe(more);

		fireEvent.click(more.querySelector("summary"));
		if (!more.open) {
			more.open = true;
			more.dispatchEvent(new Event("toggle"));
		}

		expect(pop.parentNode).toBe(document.body);
		expect(pop.style.position).toBe("fixed");
		const labels = [...pop.querySelectorAll("button")].map((button) => button.textContent.replace(/\s+/g, " ").trim());
		expect(labels.some((label) => label.includes(t("files.typeImages")))).toBe(true);
		expect(labels.some((label) => label.includes(t("files.typeVideo")))).toBe(true);
		expect(labels.some((label) => label.includes(t("files.typeAudio")))).toBe(true);
	});
});
