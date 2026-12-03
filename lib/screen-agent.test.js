import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCREEN_IMAGE_LIMIT, ScreenAgent, screenModel, validateScreenFrame } from "./screen-agent.js";
import { flushScreenLog } from "./screen-log.js";
import { Store } from "./store.js";
import { startServer } from "../server.js";

const jpeg = Buffer.from([
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkS",
  "Ew8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJ",
  "CQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIy",
  "MjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEA",
  "AAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIh",
  "MUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6",
  "Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZ",
  "mqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx",
  "8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREA",
  "AgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAV",
  "YnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hp",
  "anN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPE",
  "xcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3",
  "+iiigD//2Q==",
].join(""), "base64");
const body = (bytes = jpeg) => ({ sequence: 1, image: { mimeType: "image/jpeg", data: bytes.toString("base64") } });
const status = expected => error => error.status === expected;

test("screen admission rejects ambiguous base64 and incomplete JPEG data", () => {
  assert.equal(validateScreenFrame(body()).image.data, jpeg.toString("base64"));
  for (const data of [jpeg.toString("base64") + "\n", jpeg.toString("base64").replace(/Q==$/, "R=="), "AA=="])
    assert.throws(() => validateScreenFrame({ ...body(), image: { mimeType: "image/jpeg", data } }), status(400));
  assert.throws(() => validateScreenFrame(body(jpeg.subarray(0, -2))), status(400));
  const brokenSegment = Buffer.from(jpeg);
  brokenSegment.writeUInt16BE(65535, 4);
  assert.throws(() => validateScreenFrame(body(brokenSegment)), status(400));
});

test("screen admission bounds decoded pixel counts independently from compressed bytes", () => {
  for (const [width, height] of [[16385, 1], [6000, 6667], [0, 1]]) {
    const bytes = Buffer.from(jpeg);
    const marker = bytes.indexOf(Buffer.from([255, 192]));
    bytes.writeUInt16BE(height, marker + 5);
    bytes.writeUInt16BE(width, marker + 7);
    assert.throws(() => validateScreenFrame(body(bytes)), status(413));
  }
  assert.throws(() => validateScreenFrame(body(Buffer.alloc(SCREEN_IMAGE_LIMIT + 1))), status(413));
});

test("screen model resolution follows the answer connection", () => {
  assert.deepEqual(screenModel({ answerProvider: "deepseek", deepseekModel: "deepseek-flash" }), { kind: "deepseek", model: "deepseek-flash" });
  assert.deepEqual(screenModel({ answerProvider: "openai", answerModel: "gpt-4.1" }), { kind: "openai", model: "gpt-4.1" });
  assert.deepEqual(screenModel({ answerProvider: "chatgpt", subscriptionModel: "openai-codex/gpt-6-sol" }), { kind: "omp", provider: "openai-codex", model: "openai-codex/gpt-6-sol" });
  assert.deepEqual(screenModel({ answerProvider: "groq", subscriptionModel: "groq/llama-vision" }), { kind: "omp", provider: "groq", model: "groq/llama-vision" });
  assert.throws(() => screenModel({ answerProvider: "openai", answerModel: "gpt-4.1-nano" }), status(400));
  assert.throws(() => screenModel({ answerProvider: "ollama", answerModel: "local-model" }), status(400));
  assert.throws(() => screenModel({ answerProvider: "chatgpt", subscriptionModel: "anthropic/claude-4" }), status(400));
});

test("DeepSeek screen coding sends a vision request through its own client", async t => {
  const directory = await mkdtemp(join(tmpdir(), "ghst-screen-deepseek-"));
  t.after(async () => { await flushScreenLog(); await rm(directory, { recursive: true, force: true }); });
  const store = await new Store(directory).init();
  await store.update(state => {
    state.deepseekApiKey = "ds-key";
    state.settings.answerProvider = "deepseek";
    state.settings.deepseekModel = "deepseek-flash";
  });
  const requests = [];
  const client = {
    chat: { completions: { async create(request) {
      requests.push(request);
      return (async function* () {
        yield { choices: [{ delta: { content: `{"sequence":1,"complete":false}` } }] };
      })();
    } } },
  };
  const agent = new ScreenAgent({
    store,
    subscription: { metadata() { assert.fail("omp must not be used for DeepSeek"); } },
    createDeepseekClient(saved) {
      assert.equal(saved.state.deepseekApiKey, "ds-key");
      return client;
    },
  });
  t.after(() => agent.close());
  const result = await agent.analyze({ sessionId: store.state.sessions[0].id, body: body(), signal: new AbortController().signal });
  assert.equal(result.status, "waiting");
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.model, "deepseek-flash");
  assert.equal(request.max_tokens, 8192);
  assert.deepEqual(request.thinking, { type: "disabled" });
  assert.deepEqual(request.response_format, { type: "json_object" });
  assert.equal(request.max_completion_tokens, undefined);
  assert.equal(request.messages[0].role, "system");
  assert.equal(request.messages[1].role, "user");
  const [textBlock, imageBlock] = request.messages[1].content;
  assert.equal(textBlock.type, "text");
  assert.equal(imageBlock.type, "image_url");
  assert.match(imageBlock.image_url.url, /^data:image\/jpeg;base64,/);
});

test("DeepSeek screen recognition accepts a fenced JSON response", async t => {
  const directory = await mkdtemp(join(tmpdir(), "ghst-screen-deepseek-"));
  t.after(async () => { await flushScreenLog(); await rm(directory, { recursive: true, force: true }); });
  const store = await new Store(directory).init();
  await store.update(state => {
    state.deepseekApiKey = "ds-key";
    state.settings.answerProvider = "deepseek";
  });
  const client = {
    chat: { completions: { async create() {
      return (async function* () {
        yield { choices: [{ delta: { content: '```json\n{"sequence":1,"complete":false}\n```' } }] };
      })();
    } } },
  };
  const agent = new ScreenAgent({
    store,
    subscription: { metadata() { assert.fail("omp must not be used for DeepSeek"); } },
    createDeepseekClient: () => client,
  });
  t.after(() => agent.close());
  const result = await agent.analyze({ sessionId: store.state.sessions[0].id, body: body(), signal: new AbortController().signal });
  assert.equal(result.status, "waiting");
});

test("large screen requests retain local-origin and ordinary request limits", async t => {
  const directory = await mkdtemp(join(tmpdir(), "ghst-screen-test-"));
  const store = new Store(directory);
  const { server, shutdown, url } = await startServer({
    port: 0, store,
    subscription: { status: async () => ({ connected: false }), close() {} },
  });
  t.after(async () => {
    await shutdown();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const framePath = `/api/sessions/${store.state.sessions[0].id}/screen/frame`;
  const send = (path, payload, headers = {}) => fetch(url + path, {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(payload),
  });
  const large = body(Buffer.alloc(150 * 1024));
  const rejectedImage = await send(framePath, large);
  assert.equal(rejectedImage.status, 400);
  assert.match((await rejectedImage.json()).error, /JPEG/);
  assert.equal((await send("/api/settings", large)).status, 413);
  assert.equal((await send(framePath, body(), { Origin: "https://external.example" })).status, 403);
  assert.equal((await send(framePath, body(), { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await send(framePath, body(Buffer.alloc(SCREEN_IMAGE_LIMIT + 4096)))).status, 413);
});
