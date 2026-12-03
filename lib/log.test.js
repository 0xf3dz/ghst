import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { WebSocket } from "ws";
import { Logger, defaultLogDirectory, logs, projectRoot, redact, registerSecrets } from "./log.js";
import { Store } from "./store.js";
import { startServer } from "../server.js";

const read = (directory, stream) =>
  readFile(join(directory, `${stream}.jsonl`), "utf8");
const records = async (directory, stream) =>
  (await read(directory, stream))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

async function logDirectory(t, prefix = "ghst-log-") {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("log files retain records across restart with private permissions", async (t) => {
  const directory = await logDirectory(t);
  const first = new Logger(directory);
  await first.record("transcript", { event: "question", text: "First question" });
  const second = new Logger(directory);
  await second.record("transcript", { event: "question", text: "Second question" });
  const rows = await records(directory, "transcript");
  assert.deepEqual(rows.map(row => row.text), ["First question", "Second question"]);
  assert.notEqual(rows[0].runId, rows[1].runId);
  assert.equal((await stat(join(directory, "transcript.jsonl"))).mode & 0o777, 0o600);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
});

test("appends across logger instances and keeps long evidence intact", async (t) => {
  const directory = await logDirectory(t);
  const evidence = "Final-page evidence with original numbering. ".repeat(4000);
  for (const pass of [1, 2]) {
    const logger = new Logger(directory);
    logger.record("requests", { event: "answer.request", pass, messages: [{ role: "user", content: evidence }] });
    await logger.flush();
  }
  const rows = await records(directory, "requests");
  assert.deepEqual(rows.map((row) => row.pass), [1, 2]);
  assert.equal(rows[0].messages[0].content, evidence);
});

test("redacts API keys, authorization headers, and bearer tokens", async (t) => {
  const directory = await logDirectory(t);
  const logger = new Logger(directory);
  logger.record("events", {
    event: "settings.update",
    apiKey: "plain-openai-key",
    deepseekApiKey: "plain-deepseek-key",
    nested: { authorization: "Bearer abcdef123456", headers: { "x-api-key": "header-key" } },
    customCurl: 'curl -H "Authorization: Bearer sk-livesecret123456" -d "{}" https://example.test',
    password: "hunter2",
  });
  await logger.flush();
  const text = await read(directory, "events");
  for (const secret of [
    "plain-openai-key",
    "plain-deepseek-key",
    "abcdef123456",
    "header-key",
    "sk-livesecret123456",
    "hunter2",
  ])
    assert.doesNotMatch(text, new RegExp(secret));
  assert.equal(JSON.parse(text).apiKey, "[redacted]");
  assert.match(JSON.parse(text).customCurl, /\[redacted\]/);
});

test("deep model evidence stays complete and cyclic metadata does not discard the record", () => {
  const deep = { evidence: "Final source page" };
  let nested = deep;
  for (let index = 0; index < 20; index++) nested = { child: nested };
  assert.deepEqual(redact(nested), nested);
  const metadata = { text: "Question" };
  metadata.self = metadata;
  assert.deepEqual(redact(metadata), { text: "Question", self: "[circular]" });
});


test("a failing log write never reaches the caller", async (t) => {
  const directory = await logDirectory(t);
  const blocked = join(directory, "blocked");
  await writeFile(blocked, "not a directory");
  const failures = [];
  const logger = new Logger(blocked, { onError: (error) => failures.push(error.code) });
  assert.doesNotThrow(() => logger.record("requests", { event: "lost" }));
  await logger.flush();
  assert.equal(logger.failures, 1);
  assert.deepEqual(failures, ["EEXIST"]);
});

test("binary artifacts append exact audio frames and keep private permissions", async (t) => {
  const directory = await logDirectory(t);
  const logger = new Logger(directory);
  await logger.save("speech.pcm", Buffer.from([1, 2]));
  await logger.save("speech.pcm", Buffer.from([3, 4]), { append: true });
  assert.deepEqual(await readFile(join(directory, "artifacts/speech.pcm")), Buffer.from([1, 2, 3, 4]));
  assert.equal((await stat(join(directory, "artifacts/speech.pcm"))).mode & 0o777, 0o600);
  assert.equal((await stat(join(directory, "artifacts"))).mode & 0o777, 0o700);
});

test("registered keys stay absent from provider errors and serialized request bodies", () => {
  const key = "nonstandard-provider-key-778899";
  registerSecrets(key);
  const clean = redact({ error: new Error(`Rejected ${key}`), body: '{"api_key":"opaque-value","messages":[{"content":"source text"}]}' });
  assert.doesNotMatch(JSON.stringify(clean), /nonstandard-provider-key-778899|opaque-value/);
  assert.equal(JSON.parse(clean.body).messages[0].content, "source text");
});

test("the default folder follows GHST_LOG_DIR, tests, and the repository root", async (t) => {
  const directory = await logDirectory(t);
  assert.equal(defaultLogDirectory({ GHST_LOG_DIR: directory }), directory);
  assert.equal(defaultLogDirectory({ NODE_TEST_CONTEXT: "child" }), null);
  const root = projectRoot();
  assert.ok(root, "the test runs from a checkout");
  assert.equal(defaultLogDirectory({}), join(root, "log"));
});

function transport({ text = "DeepSeek answer [1]" } = {}) {
  return {
    client: {
      chat: {
        completions: {
          async create() {
            return (async function* () {
              yield { choices: [{ delta: { content: text } }] };
              yield { choices: [{ delta: {}, finish_reason: "stop" }] };
            })();
          },
        },
      },
    },
  };
}

test("the server records transcript text, questions, requests, responses, and startup without keys", async (t) => {
  const directory = await logDirectory(t);
  const logsPath = await logDirectory(t, "ghst-log-folder-");
  const store = await new Store(directory).init();
  const reference = {
    id: "reference",
    name: "Reference.pdf",
    type: "pdf",
    pages: [{ page: 1, text: "Prepared evidence on page one." }],
    characters: 31,
  };
  await writeFile(join(store.documentDirectory, "reference.json"), JSON.stringify(reference));
  await writeFile(join(store.documentDirectory, "reference.pdf"), "reference fixture");
  await store.update((state) => {
    state.apiKey = "openai-secret-value-1234567890";
    state.deepseekApiKey = "deepseek-secret-value-1234567890";
    state.settings.answerProvider = "deepseek";
    state.settings.deepseekModel = "deepseek-flash";
    state.documents.push({
      id: reference.id,
      sessionId: "session",
      name: reference.name,
      type: reference.type,
    });
    state.sessions.unshift({
      id: "session",
      title: "Defense",
      createdAt: "2026-01-01T00:00:00Z",
      transcript: [],
      messages: [],
    });
  });
  const fixture = transport();
  const { server, url, shutdown } = await startServer({
    port: 0,
    store,
    logsDirectory: logsPath,
    subscription: { async status() { return { connected: true }; }, close() {} },
    agentRuntime: { answer() {}, command() {}, close() {} },
    createDeepseekClient: () => fixture.client,
    createClient: () => fixture.client,
  });
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));

  const post = (path, body) =>
    fetch(`${url}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  assert.equal((await post("/api/sessions/session/transcript", { text: "Walk me through your role." })).status, 201);
  const answer = await post("/api/sessions/session/answer", {
    question: "What evidence supports the conclusion?",
    answerProvider: "deepseek",
    requestId: "request-one",
  });
  assert.equal(answer.status, 200);
  assert.match(await answer.text(), /DeepSeek answer \[1\]/);
  await logs.flush();

  const transcript = await records(logsPath, "transcript");
  assert.deepEqual(transcript.map((row) => row.event), ["transcript", "question"]);
  assert.equal(transcript[0].text, "Walk me through your role.");
  assert.equal(transcript[1].text, "What evidence supports the conclusion?");
  assert.equal(transcript[1].sessionId, "session");
  assert.equal(transcript[1].requestId, "request-one");

  const requests = await records(logsPath, "requests");
  const request = requests.find((row) => row.event === "answer.request");
  assert.equal(request.provider, "deepseek");
  assert.equal(request.model, "deepseek-flash");
  assert.equal(request.sessionId, "session");
  assert.equal(request.requestId, "request-one");
  assert.equal(request.question, "What evidence supports the conclusion?");
  assert.ok(request.messages.some((message) =>
    message.content.startsWith("Prepared PDF references") &&
    message.content.includes("Prepared evidence on page one.")));
  assert.match(request.messages.at(-1).content, /Current question:\nWhat evidence supports the conclusion\?/);

  const responses = await records(logsPath, "responses");
  const response = responses.find((row) => row.event === "answer.response");
  assert.equal(response.ok, true);
  assert.equal(response.id, request.id);
  assert.equal(response.text, "DeepSeek answer [1]");

  const events = await records(logsPath, "events");
  const start = events.find((row) => row.event === "server.start");
  assert.equal(start.provider, "deepseek");
  assert.equal(start.sessionId, "session");
  assert.equal(start.logDirectory, logsPath);
  assert.equal(start.documents, 1);

  for (const stream of ["requests", "responses", "transcript", "events"]) {
    const text = await read(logsPath, stream);
    assert.doesNotMatch(text, /openai-secret-value-1234567890/);
    assert.doesNotMatch(text, /deepseek-secret-value-1234567890/);
  }
  await shutdown();
  assert.equal((await records(logsPath, "events")).some((row) => row.event === "server.stop"), true);
});

test("a failed answer is logged with its status and partial text", async (t) => {
  const directory = await logDirectory(t);
  const logsPath = await logDirectory(t, "ghst-log-folder-");
  const store = await new Store(directory).init();
  await store.update((state) => {
    state.settings.answerProvider = "deepseek";
    state.settings.deepseekModel = "deepseek-flash";
    state.sessions.unshift({
      id: "session",
      title: "Defense",
      createdAt: "2026-01-01T00:00:00Z",
      transcript: [],
      messages: [],
    });
  });
  const client = {
    chat: {
      completions: {
        async create() {
          return (async function* () {
            yield { choices: [{ delta: { content: "Partial" } }] };
            const error = new Error("Network failed");
            error.status = 502;
            throw error;
          })();
        },
      },
    },
  };
  const { server, url } = await startServer({
    port: 0,
    store,
    logsDirectory: logsPath,
    subscription: { async status() { return { connected: true }; }, close() {} },
    agentRuntime: { answer() {}, command() {}, close() {} },
    createDeepseekClient: () => client,
    createClient: () => client,
  });
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const answer = await fetch(`${url}/api/sessions/session/answer`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question: "Question", answerProvider: "deepseek" }),
  });
  assert.equal(answer.status, 200);
  assert.match(await answer.text(), /"type":"error"/);
  await logs.flush();
  const response = (await records(logsPath, "responses")).find((row) => row.event === "answer.response");
  assert.equal(response.ok, false);
  assert.equal(response.status, 502);
  assert.equal(response.text, "Partial");
  assert.match(response.error, /DeepSeek|Network failed/);
});

test("launch archives the previous conversation and live audio survives transcript reset", async (t) => {
  const directory = await logDirectory(t);
  const logsPath = await logDirectory(t, "ghst-log-audio-");
  const store = await new Store(directory).init();
  const sessionId = store.state.sessions[0].id;
  await store.update(state => {
    state.apiKey = "audio-private-key-8800";
    state.sessions[0].transcript = [{ id: "old", text: "Previous interview question", time: "2026-11-15T01:00:00Z" }];
    state.sessions[0].messages = [{ id: "old-answer", role: "assistant", text: "Previous answer" }];
  });
  let options;
  let endAudio;
  const audioEnded = new Promise(resolve => { endAudio = resolve; });
  const { server, url, shutdown } = await startServer({
    port: 0, store, logsDirectory: logsPath,
    subscription: { async status() { return { connected: true }; }, close() {} },
    agentRuntime: { close() {} },
    createRealtime(input) {
      options = input;
      return {
        ready: Promise.resolve(),
        append() {},
        commit(seq) { input.onCompleted({ seq, transcript: "Recorded speech" }); },
        close() { endAudio(); },
      };
    },
  });
  t.after(async () => {
    await shutdown();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  });
  assert.deepEqual(store.state.sessions[0].transcript, []);
  const before = (await records(logsPath, "events")).find(row => row.event === "state.before_launch");
  assert.equal(before.state.sessions[0].transcript[0].text, "Previous interview question");
  assert.equal(before.state.sessions[0].messages[0].text, "Previous answer");
  assert.doesNotMatch(JSON.stringify(before), /audio-private-key-8800/);

  const client = new WebSocket(url.replace("http", "ws") + "/api/transcribe/stream");
  t.after(() => client.terminate());
  const [ready] = await once(client, "message");
  assert.equal(JSON.parse(ready).type, "ready");
  const complete = once(client, "message");
  client.send(Buffer.from([1, 2]));
  client.send(Buffer.from([3, 4]));
  client.send(JSON.stringify({ type: "commit", seq: 5 }));
  const [response] = await complete;
  assert.equal(JSON.parse(response).transcript, "Recorded speech");
  client.close();
  await audioEnded;
  await logs.flush();
  const audio = (await records(logsPath, "transcript")).find(row => row.event === "audio.open");
  assert.equal(audio.sessionId, sessionId);
  assert.equal(audio.streamId, options.streamId);
  assert.deepEqual(await readFile(join(logsPath, audio.artifact)), Buffer.from([1, 2, 3, 4]));
  const frames = (await records(logsPath, "requests")).filter(row => row.event === "audio.frame");
  assert.deepEqual(frames.map(row => [row.offset, row.bytes]), [[0, 2], [2, 2]]);
});
