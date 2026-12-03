import { test } from "node:test";
import assert from "node:assert/strict";
import { moveBundlesAfterBootIntro } from "../scripts/seo-early-intro.mjs";

const HUGE = "x".repeat(5000);

test("переносит module-скрипт и большой style из head после #app — H1 в начале", () => {
	const html = `<!doctype html><html><head><meta charset="utf-8"/>` +
		`<script type="module" crossorigin>${HUGE}</script>` +
		`<style>${HUGE}</style></head><body>` +
		`<div id="app"><div class="boot-shell"></div><main class="boot-intro"><h1>Уголок</h1><p>описание</p></main></div>` +
		`</body></html>`;
	const { html: out, movedScript, movedStyle, h1Offset } = moveBundlesAfterBootIntro(html);
	assert.equal(movedScript, true);
	assert.equal(movedStyle, true);
	assert.ok(h1Offset >= 0 && h1Offset < 500, `h1Offset=${h1Offset}`);
	assert.ok(out.indexOf("<h1>") < out.indexOf('<script type="module"'));
	assert.ok(out.includes('class="boot-intro"'));
	assert.ok(out.includes('class="boot-shell"'));
});

test("короткий style оболочки в head не мешает унести большой CSS", () => {
	const bootCss = "<style>.boot-shell{color:red}</style>";
	const html = `<!doctype html><html><head><meta charset="utf-8"/>` +
		bootCss +
		`<script type="module" crossorigin>${HUGE}</script>` +
		`<style>${HUGE}</style></head><body>` +
		`<div id="app"><div class="boot-shell">x</div><main class="boot-intro"><h1>Уголок</h1></main></div>` +
		`</body></html>`;
	const { html: out, movedScript, movedStyle, h1Offset } = moveBundlesAfterBootIntro(html);
	assert.equal(movedScript, true);
	assert.equal(movedStyle, true);
	assert.ok(out.includes(".boot-shell{color:red}"));
	assert.ok(out.indexOf(".boot-shell{color:red}") < out.indexOf("<h1>"));
	assert.ok(out.indexOf("<h1>") < out.indexOf('<script type="module"'));
	assert.ok(h1Offset < 400, `h1Offset=${h1Offset}`);
	assert.ok(out.indexOf(`<style>${HUGE}</style>`) > out.indexOf("</div>"));
});

test("если скрипт уже в body — ничего не ломает", () => {
	const html = `<!doctype html><html><head></head><body>` +
		`<div id="app"><main class="boot-intro"><h1>Уголок</h1></main></div>` +
		`<script type="module">ok</script></body></html>`;
	const { html: out, movedScript, h1Offset } = moveBundlesAfterBootIntro(html);
	assert.equal(movedScript, false);
	assert.equal(out, html);
	assert.ok(h1Offset < 200);
});
