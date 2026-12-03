import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./store.js";

test("a restart clears conversation history but preserves references and screen solutions", async t => {
  const directory = await mkdtemp(join(tmpdir(), "ghst-restart-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = await new Store(directory).init();
  const previousId = store.state.sessions[0].id;
  await store.update(state => {
    state.apiKey = "saved-key";
    state.settings.opacity = 0.75;
    state.documents.push({ id: "reference", sessionId: previousId, name: "reference.md" });
    const session = state.sessions[0];
    session.transcript.push({ id: "speech", text: "Old speech", time: 1 });
    session.messages.push({ id: "answer", role: "assistant", text: "Old answer" });
    session.contextMessageStart = 1;
    session.codeSolutions = [{ id: "saved-code" }];
  });
  const reopened = await new Store(directory).init();
  const session = reopened.publicState().sessions[0];
  assert.deepEqual(session.transcript, []);
  assert.deepEqual(session.messages, []);
  assert.equal(session.id, previousId);
  assert.equal(reopened.state.sessions[0].contextMessageStart, 0);
  assert.equal(reopened.state.documents[0].sessionId, session.id);
  assert.equal(reopened.publicState().documents[0].id, "reference");
  assert.deepEqual(reopened.state.sessions[0].codeSolutions, [{ id: "saved-code" }]);
  assert.equal(reopened.key(), "saved-key");
  assert.equal(reopened.state.settings.opacity, 0.75);
});
