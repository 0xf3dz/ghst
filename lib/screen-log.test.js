import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logScreen, screenLogFile } from "./screen-log.js";

test("screen log appends one JSON object per line", async t => {
  const directory = await mkdtemp(join(tmpdir(), "ghst-screen-log-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await logScreen(directory, { event: "frame", sequence: 1, model: "deepseek-flash" });
  await logScreen(directory, { event: "recognition", complete: false });
  const content = await readFile(screenLogFile(directory), "utf8");
  const lines = content.trim().split("\n");
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).event, "frame");
  assert.equal(JSON.parse(lines[0]).sequence, 1);
  assert.equal(JSON.parse(lines[1]).event, "recognition");
  assert.equal(JSON.parse(lines[1]).complete, false);
});
