import { randomUUID } from "node:crypto";
import { ollamaAnswer, customAnswer } from "./connections.js";
import { ANSWER_MODELS, DEEPSEEK_MODELS } from "./openai.js";
import { HttpError } from "./store.js";
import { logs } from "./log.js";

const AGENT_PROVIDERS = new Set(["chatgpt", "claude", "gemini", "groq"]);

function checkCancellation(signal) {
  if (signal.aborted)
    throw new HttpError(499, "The answer request was cancelled.");
}

export function answerClient(settings, createClient) {
  const client = createClient();
  if (settings.answerProvider === "deepseek") {
    if (!DEEPSEEK_MODELS.has(settings.deepseekModel))
      throw new HttpError(400, "Choose a supported DeepSeek model in Settings.");
  } else if (!ANSWER_MODELS.has(settings.answerModel))
    throw new HttpError(400, "Choose a supported answer model in Settings.");
  return client;
}

function answerModel(settings) {
  if (settings.answerProvider === "deepseek") return settings.deepseekModel;
  if (settings.answerProvider === "ollama")
    return String(settings.answerModel || "").replace(/^ollama:/, "");
  return settings.answerModel;
}


// Keep the rendered summary alongside the transport records, including when a
// consumer closes the generator before the provider finishes.
export async function* answerEvents(options) {
  const { settings } = options;
  if (AGENT_PROVIDERS.has(settings.answerProvider)) {
    yield* agentAnswerEvents(options);
    return;
  }
  const id = randomUUID();
  const startedAt = Date.now();
  const provider = settings.answerProvider;
  const model = answerModel(settings);
  const context = {
    id,
    sessionId: options.sessionId,
    requestId: options.requestId,
    provider,
    model,
  };
  let text = "";
  let completed = false;
  let failure;
  await logs.record("requests", {
    event: "answer.request",
    ...context,
    layer: "summary",
    question: options.question,
    messages: options.messages,
  });
  try {
    for await (const event of directAnswerEvents({ ...options, logContext: context })) {
      if (event.type === "delta") text += event.text;
      yield event;
    }
    completed = true;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await logs.record("responses", {
      event: "answer.response",
      ...context,
      layer: "summary",
      ok: completed,
      cancelled: !completed && !failure,
      status: failure?.status ?? null,
      error: failure ? failure.message ?? String(failure) : null,
      durationMs: Date.now() - startedAt,
      text,
    });
  }
}

async function* agentAnswerEvents({
  settings,
  messages,
  agentRuntime,
  sessionId,
  question,
  signal,
}) {
  checkCancellation(signal);
  if (!agentRuntime || typeof agentRuntime.answer !== "function")
    throw new HttpError(503, "The agent runtime is unavailable. Restart the app and try again.");
  for await (const event of agentRuntime.answer({
    sessionId,
    settings,
    messages,
    question,
    signal,
  })) {
    checkCancellation(signal);
    yield event;
  }
  checkCancellation(signal);
}

// Capture bytes before the SDK's SSE/JSON parser can discard reasoning, usage,
// malformed events, or the remainder of a chunk when the consumer stops.
function loggedFetch(fetchImpl, context) {
  return async (url, options = {}) => {
    const { signal, headers, ...request } = options;
    await logs.record("requests", {
      event: "answer.transport.request",
      ...context,
      endpoint: String(url),
      options: { ...request, headers: Object.fromEntries(new Headers(headers)), abortable: Boolean(signal) },
    });
    let response;
    try {
      response = await fetchImpl(url, options);
    } catch (error) {
      await logs.record("responses", {
        event: "answer.transport.error", ...context,
        error: { name: error?.name, message: error?.message ?? String(error), cause: error?.cause },
      });
      throw error;
    }
    await logs.record("responses", {
      event: "answer.transport.response", ...context,
      status: response.status, statusText: response.statusText,
      headers: Object.fromEntries(response.headers),
    });
    if (!response.body) return response;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let index = 0;
    let ended = false;
    const finish = async (event, details = {}) => {
      if (ended) return;
      ended = true;
      const raw = decoder.decode();
      if (raw) await logs.record("responses", { event: "answer.transport.chunk", ...context, index: index++, raw, bytes: 0 });
      await logs.record("responses", { event, ...context, chunks: index, ...details });
    };
    const body = new ReadableStream({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            await finish("answer.transport.end");
            reader.releaseLock();
            controller.close();
            return;
          }
          await logs.record("responses", {
            event: "answer.transport.chunk", ...context, index: index++,
            raw: decoder.decode(value, { stream: true }), bytes: value.byteLength,
          });
          controller.enqueue(value);
        } catch (error) {
          await finish("answer.transport.error", { error: { name: error?.name, message: error?.message ?? String(error) } });
          reader.releaseLock();
          controller.error(error);
        }
      },
      async cancel(reason) {
        await finish("answer.transport.cancelled", { reason: reason?.message ?? reason });
        try { await reader.cancel(reason); } finally { reader.releaseLock(); }
      },
    }, { highWaterMark: 0 });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}

async function* directAnswerEvents({
  settings,
  messages,
  signal,
  createClient,
  client,
  logContext,
}) {
  checkCancellation(signal);
  if (["ollama", "custom"].includes(settings.answerProvider)) {
    const generate = settings.answerProvider === "ollama" ? ollamaAnswer : customAnswer;
    for await (const text of generate({ settings, messages, signal, logContext })) yield { type: "delta", text };
    return;
  }
  checkCancellation(signal);
  const deepseek = settings.answerProvider === "deepseek";
  client ||= answerClient(settings, createClient);
  if (typeof client.withOptions === "function")
    client = client.withOptions({ fetch: loggedFetch(client.fetch, logContext) });
  const body = {
      model: deepseek ? settings.deepseekModel : settings.answerModel,
      messages,
      stream: true,
      ...(deepseek
        ? { max_tokens: 4000, thinking: { type: "disabled" } }
        : { max_completion_tokens: 4000 }),
  };
  await logs.record("requests", {
    event: "answer.sdk.request", ...logContext,
    endpoint: `${String(client.baseURL || (deepseek ? "https://api.deepseek.com" : "https://api.openai.com/v1")).replace(/\/$/, "")}/chat/completions`,
    body, options: { abortable: Boolean(signal), timeout: client.timeout, maxRetries: client.maxRetries },
  });
  const completion = await client.chat.completions.create(body, { signal });
  let finishReason;
  let hasText = false;
  let reasoningSeen = false;
  for await (const chunk of completion) {
    await logs.record("responses", { event: "answer.sdk.chunk", ...logContext, chunk });
    checkCancellation(signal);
    const choice = chunk.choices?.[0];
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    if (choice?.delta?.reasoning_content) reasoningSeen = true;
    const delta = choice?.delta?.content || choice?.delta?.refusal || "";
    if (!delta) continue;
    hasText ||= Boolean(delta.trim());
    yield { type: "delta", text: delta };
  }
  checkCancellation(signal);
  if (!hasText)
    throw new HttpError(
      502,
      `${deepseek ? "DeepSeek" : "OpenAI"} returned no answer text${reasoningSeen ? " (thinking tokens were discarded)" : ""}${finishReason ? ` (finish: ${finishReason})` : ""}. Try a more specific question.`,
    );
  if (!finishReason)
    throw new HttpError(502, "The answer stream ended unexpectedly. Try again.");
  if (finishReason === "length")
    yield {
      type: "delta",
      text: "\n\n[The model reached its response limit. Ask a narrower follow-up for the remaining detail.]",
    };
}
