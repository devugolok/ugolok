import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createUploadProgressModel } from "../src/domain/uploads/upload-progress-model.js";
import { screenSource } from "./helpers/screen-source.js";

test("Files: заливка — честная модель на строку, без 50/50", () => {
	const src = screenSource("files");
	assert.doesNotMatch(src, /fileProgressPercent|\* 50\)/);
	assert.match(src, /updateFileAt\(i, fileProgressRow\(model, p\)\)\)\(createUploadProgressModel\(\[file\.size\]\)\)/);
	assert.match(src, /uploadStageLabel\(t, \{ phase: snap\.phase/);
});

test("Files: события putFileStreaming дают монотонную долю и фазы", () => {
	let now = 0;
	const m = createUploadProgressModel([4 * 1024 * 1024], { now: () => now, storage: null });
	const seen = [];
	for (let i = 1; i <= 4; i++) ((now += 500), seen.push(m.update(0, { phase: "encrypt", chunksDone: i, chunksTotal: 4, bytesDone: i * 1024 * 1024 })));
	for (let i = 1; i <= 4; i++) ((now += 500), seen.push(m.update(0, { phase: "upload", bytesSent: i * 1024 * 1024, bytesTotal: 4 * 1024 * 1024 })));
	seen.push(m.update(0, { phase: "manifest" }));
	for (let i = 1; i < seen.length; i++) assert.ok(seen[i].fraction >= seen[i - 1].fraction);
	assert.deepEqual([seen[0].phase, seen[5].phase, seen.at(-1).phase], ["preparing", "sending", "finishing"]);
});
