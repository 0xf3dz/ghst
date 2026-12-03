import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import OpenAI from "openai";
import { answerEvents } from "./answers.js";
import { customAnswer, ollamaAnswer } from "./connections.js";
import { logs } from "./log.js";
import { RealtimeTranscription } from "./realtime.js";

async function withRecords(run) {
  const directory = await mkdtemp(join(tmpdir(), "ghst-direct-log-"));
  const previous = logs.directory;
  logs.directory = directory;
  const records = async (stream) => {
    await logs.flush();
    const text = await readFile(join(directory, `${stream}.jsonl`), "utf8");
    return text.trim().split("\n").map((line) => JSON.parse(line));
  };
  try { await run(records); }
  finally {
    await logs.flush();
    logs.directory = previous;
    await rm(directory, { recursive: true, force: true });
  }
}

function sdkOptions(fetchImpl, provider = "openai") {
  return {
    settings: { answerProvider: provider, answerModel: "gpt-4.1", deepseekModel: "deepseek-flash" },
    messages: [{ role: "user", content: "Explain." }],
    signal: new AbortController().signal,
    sessionId: "session-test", requestId: "request-test",
    client: new OpenAI({ apiKey: "test-secret", baseURL: "https://example.test/v1", fetch: fetchImpl, maxRetries: 0 }),
  };
}

async function collect(events) {
  const result = [];
  for await (const event of events) result.push(event);
  return result;
}

test("SDK transport records actual request and malformed raw SSE before parsing fails", async () => {
  await withRecords(async (records) => {
    const raw = 'data: {"choices":[}\n\n';
    let actualBody;
    const options = sdkOptions(async (_url, init) => {
      actualBody = init.body;
      return new Response(raw, { headers: { "content-type": "text/event-stream" } });
    }, "deepseek");
    await assert.rejects(collect(answerEvents(options)));
    const requests = await records("requests");
    const transport = requests.find((row) => row.event === "answer.transport.request");
    assert.equal(transport.endpoint, "https://example.test/v1/chat/completions");
    assert.equal(transport.options.body, actualBody);
    assert.deepEqual(JSON.parse(actualBody).thinking, { type: "disabled" });
    assert.equal(transport.requestId, "request-test");
    assert.equal(JSON.stringify(transport).includes("test-secret"), false);
    const responses = await records("responses");
    assert.equal(responses.filter((row) => row.event === "answer.transport.chunk").map((row) => row.raw).join(""), raw);
    assert.equal(responses.find((row) => row.event === "answer.response").ok, false);
  });
});

test("consumer cancellation keeps the complete received provider chunk including usage and reasoning", async () => {
  await withRecords(async (records) => {
    const chunks = [
      { choices: [{ delta: { content: "Answer", reasoning_content: "Reasoning" }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: "stop" }], usage: { total_tokens: 42 } },
    ];
    const raw = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
    const options = sdkOptions(async () => new Response(raw, { headers: { "content-type": "text/event-stream" } }));
    for await (const event of answerEvents(options)) { assert.equal(event.text, "Answer"); break; }
    const responses = await records("responses");
    assert.equal(responses.filter((row) => row.event === "answer.transport.chunk").map((row) => row.raw).join(""), raw);
    const summary = responses.find((row) => row.event === "answer.response");
    assert.equal(summary.cancelled, true);
    assert.equal(summary.text, "Answer");
    assert.equal(summary.id, responses.find((row) => row.event === "answer.transport.chunk").id);
  });
});

test("Ollama transport retains reasoning, evaluation counts and actual generation options", async () => {
  await withRecords(async (records) => {
    const payload = { message: { role: "assistant", content: "Answer", thinking: "Thought" }, done: true, eval_count: 8, done_reason: "stop" };
    const raw = JSON.stringify(payload) + "\n";
    assert.deepEqual(await collect(ollamaAnswer({
      settings: { answerModel: "ollama:local", ollamaUrl: "http://localhost:11434/" },
      messages: [{ role: "user", content: "Question" }],
      logContext: { id: "ollama-test" },
      fetchImpl: async () => new Response(raw),
    })), ["Answer"]);
    const request = (await records("requests"))[0];
    assert.equal(request.endpoint, "http://localhost:11434/api/chat");
    assert.deepEqual(JSON.parse(request.options.body), { model: "local", messages: [{ role: "user", content: "Question" }], stream: true });
    assert.equal((await records("responses")).find((row) => row.event === "service.chunk").raw, raw);
  });
});

test("custom nonstream requests preserve payloads and raw errors without credentials", async () => {
  await withRecords(async (records) => {
    const settings = {
      answerModel: "custom-model",
      customCurl: `curl https://example.test/completion -H 'Authorization: Bearer custom-secret' -d '{"model":"{{model}}","messages":{{messages}},"temperature":0.25,"api_key":"body-secret"}'`,
    };
    const raw = '{"error":{"message":"Provider rejected input","code":"bad_request"},"usage":{"total_tokens":3}}';
    await assert.rejects(collect(customAnswer({ settings, messages: [], fetchImpl: async () => new Response(raw, { status: 422 }) })), /HTTP 422/);
    const request = (await records("requests"))[0];
    assert.equal(request.endpoint, "https://example.test/completion");
    assert.equal(JSON.stringify(request).includes("custom-secret"), false);
    assert.equal(JSON.stringify(request).includes("body-secret"), false);
    const body = typeof request.options.body === "string" ? JSON.parse(request.options.body) : request.options.body;
    assert.equal(body.temperature, 0.25);
    assert.equal((await records("responses")).find((row) => row.event === "service.chunk").raw, raw);
  });
});

test("realtime records control frames, unknown events, invalid JSON and audio offsets under one stream ID", async () => {
  await withRecords(async (records) => {
    class Socket {
      readyState = 0;
      frames = [];
      send(raw) { this.frames.push(JSON.parse(raw)); }
      close() {}
    }
    const session = new RealtimeTranscription({ apiKey: "never-log-me", streamId: "speech-test", sessionId: "session-test", WebSocketImpl: Socket });
    const audio = Buffer.from([1, 2, 3, 4]);
    session.append(audio);
    session.commit(9);
    session.socket.readyState = 1;
    session.socket.onopen();
    session.receive('{"type":"session.updated"}');
    await session.ready;
    session.receive('{"type":"input_audio_buffer.committed","item_id":"item-test"}');
    session.receive('{"type":"unknown.provider.event","usage":{"seconds":2}}');
    session.receive('not json');
    session.close();
    const rows = await records("transcript");
    assert.equal(rows.every((row) => row.streamId === "speech-test"), true);
    assert.equal(JSON.stringify(rows).includes(audio.toString("base64")), false);
    assert.equal(JSON.stringify(rows).includes("never-log-me"), false);
    const outgoing = rows.filter((row) => row.event === "transcription.outbound");
    assert.equal(JSON.parse(outgoing[0].raw).type, "session.update");
    assert.equal(outgoing[1].audioBytes, 4);
    assert.equal(outgoing[2].audioByteOffset, 4);
    assert.equal(outgoing[2].seq, 9);
    assert.deepEqual(rows.find((row) => row.message?.type === "unknown.provider.event").message.usage, { seconds: 2 });
    assert.equal(rows.find((row) => row.event === "transcription.inbound.invalid").raw, "not json");
  });
});
