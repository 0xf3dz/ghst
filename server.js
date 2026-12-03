import { PersistentOmp } from "./lib/omp-agent.js";
import { ScreenAgent, SCREEN_BODY_LIMIT } from "./lib/screen-agent.js";
import { validateConnectionSettings, localModels, localTranscribe } from "./lib/connections.js";
import express from "express";
import multer from "multer";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { chmod, readFile, rm } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Store, HttpError, boundedText } from "./lib/store.js";
import { Documents } from "./lib/documents.js";
import { Subscription } from "./lib/subscription.js";
import { answerClient, answerEvents } from "./lib/answers.js";
import {
  ANSWER_MODELS,
  DEEPSEEK_MODELS,
  answerMessages,
  clientFor,
  deepseekClientFor,
  deepseekModelError,
  modelError,
} from "./lib/openai.js";
import {
  DEFAULT_TRANSCRIPTION_MODEL,
  REALTIME_MODELS,
  RealtimeTranscription,
} from "./lib/realtime.js";
import { WebSocketServer } from "ws";
import { configureLogs, defaultLogDirectory, logs, registerSecrets } from "./lib/log.js";

const ROOT = dirname(fileURLToPath(import.meta.url));
const asyncRoute = (handler) => (req, res, next) =>
  Promise.resolve(handler(req, res)).catch(next);
const sessionSize = (session) =>
  session.transcript.reduce((sum, entry) => sum + entry.text.length, 0) +
  session.messages.reduce((sum, message) => sum + message.text.length, 0);

function requestId(req) {
  const value = req.body?.requestId ?? req.get("Idempotency-Key");
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(value))
    throw new HttpError(
      400,
      "The request ID must contain 1 to 128 letters, digits, underscores, or hyphens.",
    );
  return value;
}

function requireJSON(req, _res, next) {
  if (
    !req.is("application/json") ||
    !req.body ||
    Array.isArray(req.body) ||
    typeof req.body !== "object"
  )
    return next(
      new HttpError(
        400,
        "Send a JSON object with Content-Type: application/json.",
      ),
    );
  next();
}

function validateSubscriptionModel(model) {
  return validateConnectionSettings({ subscriptionModel: model }).subscriptionModel;
}

function settingsUpdate(body) {
  const update = validateConnectionSettings(body);
  if (body.language !== undefined) {
    if (
      typeof body.language !== "string" ||
      !/^([a-z]{2,3})?$/i.test(body.language)
    )
      throw new HttpError(
        400,
        "Use an ISO language code such as en or es, or leave the language empty.",
      );
    update.language = body.language.toLowerCase();
  }
  if (body.opacity !== undefined) {
    if (
      typeof body.opacity !== "number" ||
      !Number.isFinite(body.opacity) ||
      body.opacity < 0.5 ||
      body.opacity > 1
    )
      throw new HttpError(400, "Window opacity must be between 0.5 and 1.");
    update.opacity = body.opacity;
  }
  if (
    body.apiKey !== undefined &&
    (typeof body.apiKey !== "string" ||
      body.apiKey.trim().length > 512 ||
      /[\u0000-\u0020\u007f]/.test(body.apiKey.trim()))
  )
    throw new HttpError(
      400,
      "The API key must be a single value with no spaces, up to 512 characters.",
    );
  if (
    body.deepseekApiKey !== undefined &&
    (typeof body.deepseekApiKey !== "string" ||
      body.deepseekApiKey.trim().length > 512 ||
      /[\u0000-\u0020\u007f]/.test(body.deepseekApiKey.trim()))
  )
    throw new HttpError(
      400,
      "The DeepSeek API key must be a single value with no spaces, up to 512 characters.",
    );
  return update;
}

function safeMarkdown(value) {
  return value.replace(/[\r\n]+/g, " ").replace(/([\\`*_{}\[\]<>#|])/g, "\\$1");
}

function exportSession(session) {
  const lines = [
    `# ${safeMarkdown(session.title)}`,
    "",
    `Created: ${session.createdAt}`,
    "",
    "## Transcript",
    "",
  ];
  if (!session.transcript.length) lines.push("No transcript entries.", "");
  for (const entry of session.transcript)
    lines.push(`### ${entry.time}`, "", entry.text, "");
  lines.push("## Questions and answers", "");
  if (!session.messages.length) lines.push("No questions or answers.", "");
  for (const message of session.messages) {
    lines.push(
      `### ${message.role === "user" ? "Question" : "Answer"}`,
      "",
      message.text,
      "",
    );
    if (message.sources?.length) {
      lines.push("Sources:", "");
      for (const source of message.sources)
        lines.push(
          `- ${safeMarkdown(source.name)}, p. ${source.page}`,
          `  ${source.text.replace(/\s+/g, " ")}`,
          "",
        );
    }
  }
  return lines.join("\n");
}

async function cleanupUpload(req) {
  const files = [
    ...(Array.isArray(req.files) ? req.files : []),
    ...(req.file ? [req.file] : []),
  ];
  await Promise.all(
    files.map((file) => rm(file.path, { force: true }).catch(() => {})),
  );
}

function sendEvent(res, event) {
  return new Promise((resolveEvent, reject) => {
    if (res.destroyed || res.writableEnded)
      return reject(new Error("Response closed"));
    res.write(`${JSON.stringify(event)}\n`, (error) =>
      error ? reject(error) : resolveEvent(),
    );
  });
}

export async function startServer({
  port = process.env.PORT || 3210,
  store = new Store(),
  subscription = new Subscription(),
  createClient = clientFor,
  createDeepseekClient = deepseekClientFor,
  createRealtime = (options) => new RealtimeTranscription(options),
  agentRuntime,
  screenRuntime,
  logsDirectory,
} = {}) {
  port = Number(port);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error("PORT must be an integer from 0 to 65535.");
  const logDirectory =
    logsDirectory === undefined ? defaultLogDirectory() : logsDirectory;
  configureLogs(logDirectory);
  if (logs.enabled) {
    try {
      const previous = JSON.parse(await readFile(store.path, "utf8"));
      registerSecrets(previous.apiKey, previous.deepseekApiKey, process.env.OPENAI_API_KEY, process.env.DEEPSEEK_API_KEY);
      await logs.record("events", { event: "state.before_launch", state: previous });
    } catch (error) {
      if (error.code !== "ENOENT")
        await logs.record("events", { event: "state.archive_error", error });
    }
  }
  await store.init();
  registerSecrets(store.key(), store.deepseekKey());
  if (
    store.state.settings.transcribeProvider === "openai" &&
    !REALTIME_MODELS.has(store.state.settings.transcribeModel)
  )
    await store.update((state) => {
      state.settings.transcribeModel = DEFAULT_TRANSCRIPTION_MODEL;
    });
  const documents = await new Documents(store).init();
  agentRuntime ||= new PersistentOmp({ store, documents });
  screenRuntime ||= new ScreenAgent({ store, subscription, createClient, createDeepseekClient });
  const answering = new Map();
  const transcriptions = new Set();
  const activeTasks = new Set();
  const app = express();
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    const expected = new Set([
      `127.0.0.1:${req.socket.localPort}`,
      `localhost:${req.socket.localPort}`,
    ]);
    if (!expected.has(req.get("host")))
      return res
        .status(403)
        .json({ error: "This service accepts local requests only." });
    res.set({
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
    });
    if (req.path.startsWith("/api/")) res.set("Cache-Control", "no-store");
    const origin = req.get("origin");
    if (origin && origin !== `http://${req.get("host")}`)
      return res
        .status(403)
        .json({ error: "Cross-origin requests are not allowed." });
    if (req.get("sec-fetch-site") === "cross-site")
      return res
        .status(403)
        .json({ error: "Cross-site requests are not allowed." });
    next();
  });
  const ordinaryJSON = express.json({ limit: "128kb", strict: true });
  const screenJSON = express.json({ limit: SCREEN_BODY_LIMIT, strict: true });
  app.use((req, res, next) => {
    req.screenFrame = req.method === "POST" && /^\/api\/sessions\/[^/]+\/screen\/frame\/?$/.test(req.path);
    return (req.screenFrame ? screenJSON : ordinaryJSON)(req, res, next);
  });
  app.use((req, res, next) => {
    if (!req.path.startsWith("/api/")) return next();
    req.logId = randomUUID();
    const context = { httpId: req.logId, method: req.method, path: req.path };
    registerSecrets(req.body?.apiKey, req.body?.deepseekApiKey);
    logs.record("events", {
      event: "http.request",
      ...context,
      body: req.screenFrame ? { sequence: req.body?.sequence, image: "[see screen artifacts]" } : req.body,
    });
    const json = res.json;
    res.json = function (body) {
      logs.record("events", { event: "http.response", ...context, status: res.statusCode, body });
      return json.call(this, body);
    };
    res.once("close", () => {
      logs.record("events", { event: "http.closed", ...context, status: res.statusCode, completed: res.writableEnded });
    });
    next();
  });
  app.use("/api/sessions/:sessionId", (req, _res, next) => {
    if (req.params.sessionId !== store.state.sessions[0].id)
      return next(new HttpError(404, "Conversation not found."));
    next();
  });

  app.post("/api/log", requireJSON, asyncRoute(async (req, res) => {
    const event = boundedText(req.body.event, "Log event", 128);
    await logs.record("events", { ...req.body, event: `client.${event}`, httpId: req.logId });
    res.status(204).end();
  }));

  app.post("/api/sessions/:id/screen/frame", requireJSON, asyncRoute(async (req, res) => {
    const controller = new AbortController();
    const abort = () => { if (!res.writableEnded) controller.abort(); };
    req.once("aborted", abort);
    res.once("close", abort);
    if (req.aborted || res.destroyed) controller.abort();
    try {
      const result = await screenRuntime.analyze({ sessionId: req.params.id, body: req.body, signal: controller.signal });
      if (!controller.signal.aborted && !res.destroyed) res.json(result);
    } finally {
      req.off("aborted", abort);
      res.off("close", abort);
    }
  }));

  const disk = multer.diskStorage({
    destination: (_req, _file, callback) =>
      callback(null, store.uploadDirectory),
    filename: (_req, file, callback) =>
      callback(
        null,
        `${randomUUID()}${extname(file.originalname).toLowerCase()}`,
      ),
  });
  const referencesUpload = multer({
    storage: disk,
    limits: { fileSize: 100 * 1024 * 1024, files: 8, fields: 0, parts: 8 },
    fileFilter: (_req, file, callback) =>
      callback(
        [".pdf", ".md"].includes(extname(file.originalname).toLowerCase())
          ? null
          : new HttpError(
              400,
              "Upload only PDF (.pdf) or Markdown (.md) files.",
            ),
        true,
      ),
  }).array("files", 8);
  const audioUpload = multer({
    storage: disk,
    limits: { fileSize: 24 * 1024 * 1024, files: 1, fields: 0, parts: 1 },
    fileFilter: (_req, file, callback) =>
      callback(
        extname(file.originalname).toLowerCase() === ".wav"
          ? null
          : new HttpError(400, "Upload a complete WAV audio file."),
        true,
      ),
  }).single("audio");

  app.get(
    "/api/state",
    asyncRoute(async (_req, res) => {
      const state = store.publicState();
      res.json({
        ...state,
        subscription: await subscription.status({
          model: state.settings.subscriptionModel,
        }),
      });
    }),
  );
  app.get(
    "/api/models",
    asyncRoute(async (req, res) => {
      const metadata =
        typeof subscription.metadata === "function"
          ? await subscription.metadata(false, req.query.provider || store.state.settings.answerProvider)
          : null;
      const subscriptionModels = new Set(metadata?.models ?? []);
      const configuredModel = store.state.settings.subscriptionModel;
      if (configuredModel) subscriptionModels.add(configuredModel);
      res.json({
        subscriptionModels: [...subscriptionModels],
        apiModels: [...ANSWER_MODELS],
        deepseekModels: [...DEEPSEEK_MODELS],
        ollamaModels: await localModels(store.state.settings).catch(() => []),
      });
    }),
  );
  app.get(
    "/api/subscription",
    asyncRoute(async (_req, res) => {
      res.json(
        await subscription.status({
          model: store.state.settings.subscriptionModel,
        }),
      );
    }),
  );
  app.post(
    "/api/subscription/check",
    requireJSON,
    asyncRoute(async (req, res) => {
      const model =
        req.body.subscriptionModel === undefined
          ? store.state.settings.subscriptionModel
          : validateSubscriptionModel(req.body.subscriptionModel);
      res.json(
        await subscription.status({
          refresh: true,
          model,
        }),
      );
    }),
  );
  app.post(
    "/api/settings",
    requireJSON,
    asyncRoute(async (req, res) => {
      const body = { ...store.state.settings, ...req.body };
      if (req.body.customCurl === "") body.customCurl = store.state.settings.customCurl;
      const update = settingsUpdate(body);
      await store.update((state) => {
        Object.assign(state.settings, update);
        if (req.body.apiKey?.trim()) state.apiKey = req.body.apiKey.trim();
        if (req.body.deepseekApiKey?.trim()) state.deepseekApiKey = req.body.deepseekApiKey.trim();
      });
      const state = store.publicState();
      logs.record("events", {
        event: "settings.update",
        changed: Object.keys(update),
        provider: state.settings.answerProvider,
        model:
          state.settings.answerProvider === "deepseek"
            ? state.settings.deepseekModel
            : state.settings.answerModel,
        apiKeyUpdated: Boolean(req.body.apiKey?.trim()),
        deepseekApiKeyUpdated: Boolean(req.body.deepseekApiKey?.trim()),
      });
      res.json({ configured: state.configured, settings: state.settings });
    }),
  );
  app.get("/api/key", (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ apiKey: store.key(), deepseekApiKey: store.deepseekKey(), customCurl: store.state.settings.customCurl || "" });
  });
  app.post(
    "/api/sessions/:sessionId/documents",
    referencesUpload,
    asyncRoute(async (req, res) => {
      try {
        const artifacts = [];
        if (logs.enabled) {
          for (const file of req.files || []) {
            const artifact = await logs.save(`${randomUUID()}${extname(file.originalname)}`, await readFile(file.path));
            artifacts.push({ name: file.originalname, artifact });
          }
          await logs.record("events", { event: "documents.input", sessionId: req.params.sessionId, artifacts });
        }
        const added = await documents.add(req.files || [], req.params.sessionId);
        logs.record("events", {
          event: "documents.add",
          sessionId: req.params.sessionId,
          documents: (added || []).map((item) => ({
            id: item.id,
            name: item.name,
            type: item.type,
            pages: item.pages,
            characters: item.characters,
          })),
        });
        res.status(201).json({ documents: added });
      } finally {
        await cleanupUpload(req);
      }
    }),
  );
  app.delete(
    "/api/sessions/:sessionId/documents/:id",
    asyncRoute(async (req, res) => {
      await documents.remove(req.params.id, req.params.sessionId);
      logs.record("events", {
        event: "documents.remove",
        sessionId: req.params.sessionId,
        id: req.params.id,
      });
      res.json({ ok: true });
    }),
  );

  app.post(
    "/api/sessions/:id/transcript",
    requireJSON,
    asyncRoute(async (req, res) => {
      const text = boundedText(req.body.text, "Transcript text", 32000);
      const operationId = requestId(req);
      const entry = await store.update((state) => {
        const session = store.session(req.params.id, state);
        if (operationId) {
          const existing = session.transcript.find(
            (item) => item.requestId === operationId,
          );
          if (existing) {
            if (existing.text !== text)
              throw new HttpError(
                409,
                "This request ID was already used with different transcript text.",
              );
            return existing;
          }
        }
        if (
          sessionSize(session) + text.length > 2000000 ||
          session.transcript.length >= 10000
        )
          throw new HttpError(
            413,
            "This conversation has reached its saved history limit. Export it to retain a readable copy.",
          );
        const item = {
          id: randomUUID(),
          text,
          time: new Date().toISOString(),
          ...(operationId ? { requestId: operationId } : {}),
        };
        session.transcript.push(item);
        return item;
      });
      await logs.record("transcript", {
        event: "transcript",
        sessionId: req.params.id,
        id: entry.id,
        requestId: operationId ?? null,
        time: entry.time,
        text: entry.text,
      });
      res.status(201).json({ id: entry.id, text: entry.text, time: entry.time });
    }),
  );
  app.get("/api/sessions/:id/export", (req, res, next) => {
    try {
      const session = store.session(req.params.id);
      res.set(
        "Content-Disposition",
        `attachment; filename="research-session-${session.id}.md"`,
      );
      res.type("text/markdown").send(exportSession(session));
    } catch (error) {
      next(error);
    }
  });

  app.post(
    "/api/transcribe",
    (req, _res, next) => {
      try {
        req.transcriptionSettings = { ...store.state.settings };
        if (req.transcriptionSettings.transcribeProvider !== "local")
          throw new HttpError(
            409,
            "OpenAI transcription uses a live speech stream. Select Local Whisper to send complete WAV files.",
          );
        if (transcriptions.size >= 3)
          throw new HttpError(
            429,
            "Three audio requests are already running. Wait before sending another.",
          );
        next();
      } catch (error) {
        next(error);
      }
    },
    audioUpload,
    asyncRoute(async (req, res) => {
      if (!req.file)
        throw new HttpError(400, "Attach a WAV file in the audio field.");
      if (transcriptions.size >= 3)
        throw new HttpError(
          429,
          "Three audio requests are already running. Wait before sending another.",
        );
      const controller = new AbortController();
      transcriptions.add(controller);
      let finishTask;
      const done = new Promise(resolve => { finishTask = resolve; });
      activeTasks.add(done);
      res.on("close", () => {
        if (!res.writableEnded) controller.abort();
      });
      try {
        await chmod(req.file.path, 0o600);
        const startedAt = Date.now();
        const settings = req.transcriptionSettings;
        const context = { id: req.logId, sessionId: store.state.sessions[0]?.id };
        const artifact = logs.enabled ? await logs.save(`${req.logId}.wav`, await readFile(req.file.path)) : null;
        logs.record("requests", {
          event: "transcription.request",
          transport: "local-whisper",
          ...context,
          artifact,
          endpoint: `${settings.transcribeUrl || "http://127.0.0.1:8080"}/inference`,
          model: settings.transcribeModel,
          language: settings.language || null,
          bytes: req.file.size,
        });
        let text;
        try {
          text = await localTranscribe({
            settings,
            path: req.file.path,
            signal: controller.signal,
            logContext: context,
          });
        } catch (error) {
          logs.record("responses", {
            event: "transcription.response",
            transport: "local-whisper",
            ...context,
            ok: false,
            durationMs: Date.now() - startedAt,
            error: error?.message ?? String(error),
          });
          throw error;
        }
        logs.record("responses", {
          event: "transcription.response",
          transport: "local-whisper",
          ...context,
          ok: true,
          durationMs: Date.now() - startedAt,
          text,
        });
        if (!res.destroyed) res.json({ text });
      } finally {
        transcriptions.delete(controller);
        await cleanupUpload(req);
        activeTasks.delete(done);
        finishTask();
      }
    }),
  );

  app.post("/api/sessions/:id/agent/command", requireJSON, asyncRoute(async (req, res) => {
    store.session(req.params.id);
    if (!["chatgpt", "claude", "gemini", "groq"].includes(store.state.settings.answerProvider))
      throw new HttpError(400, "Select an omp answer connection to respond to this request.");
    res.json(await agentRuntime.command(req.params.id, req.body));
  }));
  app.post(
    "/api/sessions/:id/answer",
    requireJSON,
    asyncRoute(async (req, res) => {
      const requestedProvider = req.body.answerProvider;
      if (
        requestedProvider !== undefined &&
        requestedProvider !== store.state.settings.answerProvider
      )
        throw new HttpError(
          409,
          "The answer connection changed. Send this question again with the selected connection.",
        );
      const question = boundedText(req.body.question, "Question", 12000);
      const operationId = requestId(req);
      const sessionId = req.params.id;
      const snapshot = store.session(sessionId);
      if (answering.has(sessionId))
        throw new HttpError(
          409,
          "An answer is already running for this session. Wait for it to finish.",
        );
      if (
        snapshot.messages.length >= 2000 ||
        sessionSize(snapshot) + question.length + 64000 > 2000000
      )
        throw new HttpError(
          413,
          "This conversation has reached its saved history limit. Export it to retain a readable copy.",
        );
      if (operationId) {
        const previous = snapshot.messages
          .slice(snapshot.contextMessageStart || 0)
          .find(
            (message) =>
              message.role === "assistant" && message.requestId === operationId,
          );
        if (previous) {
          if (previous.question !== question)
            throw new HttpError(
              409,
              "This request ID was already used with another question.",
            );
          res.type("application/x-ndjson");
          const { id, role, text, sources } = previous;
          await sendEvent(res, {
            type: "done",
            message: { id, role, text, ...(sources ? { sources } : {}) },
          });
          return res.end();
        }
      }
      logs.record("transcript", {
        event: "question",
        sessionId,
        requestId: operationId ?? null,
        provider: store.state.settings.answerProvider,
        text: question,
      });
      const controller = new AbortController();
      answering.set(sessionId, controller);
      let finishTask;
      const done = new Promise(resolve => { finishTask = resolve; });
      activeTasks.add(done);
      res.on("close", () => {
        if (!res.writableEnded) controller.abort();
      });
      try {
        const settings = { ...store.state.settings };
        if (
          requestedProvider !== undefined &&
          requestedProvider !== settings.answerProvider
        )
          throw new HttpError(
            409,
            "The answer connection changed. Send this question again with the selected connection.",
          );
        const makeClient =
          settings.answerProvider === "deepseek"
            ? () => createDeepseekClient(store)
            : () => createClient(store);
        let client;
        if (["openai", "deepseek"].includes(settings.answerProvider)) {
          client = answerClient(settings, makeClient);
        } else if (["chatgpt", "claude", "gemini", "groq"].includes(settings.answerProvider)) {
          validateSubscriptionModel(settings.subscriptionModel);
        } else if (!["ollama", "custom"].includes(settings.answerProvider)) {
          throw new HttpError(
            400,
            "Choose a supported answer provider in Settings.",
          );
        }
        const messages = await documents.exclusive(() => answerMessages({
          settings,
          session: snapshot,
          question,
          skills: documents.skills(sessionId),
          referenceContext: documents.referenceContext(sessionId),
        }));
        const userMessageId = await store.update((state) => {
          const session = store.session(sessionId, state);
          if (
            session.messages.length >= 2000 ||
            sessionSize(session) + question.length + 64000 > 2000000
          )
            throw new HttpError(
              413,
              "This conversation has reached its saved history limit. Export it to retain a readable copy.",
            );
          const previous = session.messages.at(-1);
          if (
            previous?.role === "user" &&
            previous.pending &&
            previous.text === question &&
            previous.requestId === operationId
          )
            return previous.id;
          if (
            operationId &&
            session.messages.some(
              (message) =>
                message.requestId === operationId && message.text !== question,
            )
          )
            throw new HttpError(
              409,
              "This request ID was already used with another question.",
            );
          const message = {
            id: randomUUID(),
            role: "user",
            text: question,
            pending: true,
            ...(operationId ? { requestId: operationId } : {}),
          };
          session.messages.push(message);
          return message.id;
        });
        res.set({
          "Content-Type": "application/x-ndjson; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Accel-Buffering": "no",
        });
        res.flushHeaders();
        let text = "";
        const agentEvents = [];
        let activityCharacters = 0;
        try {
          for await (const event of answerEvents({
            settings,
            messages,
            signal: controller.signal,
            createClient: makeClient,
            client,
            agentRuntime,
            sessionId,
            requestId: operationId,
            question,
          })) {
            if (controller.signal.aborted)
              throw new HttpError(499, "The answer request was cancelled.");
            if (event.type === "delta") {
              text += event.text;
              if (text.length > 64000) {
                controller.abort();
                throw new HttpError(
                  502,
                  "The answer exceeded the local response limit. Ask a narrower question.",
                );
              }
            }
            if (event.type === "agent" && agentEvents.length < 200) {
              const size = JSON.stringify(event.event).length;
              if (activityCharacters + size <= 256000) {
                agentEvents.push(event.event);
                activityCharacters += size;
              }
            }
            await sendEvent(res, event);
            logs.record("responses", { event: "answer.event", sessionId, requestId: operationId, httpId: req.logId, data: event });
          }
          if (controller.signal.aborted)
            throw new HttpError(499, "The answer request was cancelled.");
          const message = {
            id: randomUUID(),
            role: "assistant",
            text,
            ...(agentEvents.length ? { agentEvents } : {}),
          };
          await store.update((state) => {
            const session = store.session(sessionId, state);
            const userMessage = session.messages.find(
              (item) => item.id === userMessageId,
            );
            if (userMessage) delete userMessage.pending;
            session.messages.push({
              ...message,
              ...(operationId ? { requestId: operationId, question } : {}),
            });
          });
          await sendEvent(res, { type: "done", message });
          await logs.record("responses", { event: "answer.saved", sessionId, requestId: operationId, httpId: req.logId, message });
        } catch (error) {
          const safe =
            settings.answerProvider === "deepseek"
              ? deepseekModelError(error)
              : modelError(error);
          await logs.record("responses", { event: "answer.error", sessionId, requestId: operationId, httpId: req.logId, error, text });
          if (!res.destroyed && !res.writableEnded)
            await sendEvent(res, { type: "error", error: safe.message });
        }
        if (!res.destroyed) res.end();
      } finally {
        answering.delete(sessionId);
        activeTasks.delete(done);
        finishTask();
      }
    }),
  );

  app.use("/api", (_req, res) =>
    res.status(404).json({ error: "API endpoint not found." }),
  );
  app.use(
    express.static(join(ROOT, "public"), { dotfiles: "deny", etag: false }),
  );
  app.use((_req, res) =>
    res.status(404).json({ error: "Resource not found." }),
  );
  app.use((error, req, res, _next) => {
    logs.record("events", { event: "http.error", httpId: req.logId, method: req.method, path: req.path, error });
    void cleanupUpload(req);
    if (res.headersSent) {
      if (!res.destroyed && !res.writableEnded)
        res.end(
          `${JSON.stringify({ type: "error", error: "The request could not be completed." })}\n`,
        );
      return;
    }
    if (error instanceof multer.MulterError) {
      const message =
        error.code === "LIMIT_FILE_SIZE"
          ? "The upload is too large. PDF files support up to 100 MB; audio supports up to 24 MB."
          : "Invalid upload. Use the files field for up to eight references, or the audio field for one WAV file.";
      return res.status(413).json({ error: message });
    }
    if (error.type === "entity.too.large")
      return res
        .status(413)
        .json({ error: req.screenFrame ? "Screen images must not exceed 6 MiB decoded (8 MiB base64)." : "The JSON request body exceeds 128 KB." });
    if (error.type === "entity.parse.failed")
      return res
        .status(400)
        .json({ error: "The request contains invalid JSON." });
    const safe =
      error instanceof HttpError
        ? error
        : new HttpError(
            500,
            "The local request failed. Check available disk space and data-directory permissions, then try again.",
          );
    logs.record("events", {
      event: "request.error",
      method: req.method,
      path: req.path,
      status: safe.status,
      message: safe.message,
    });
    res.status(safe.status).json({ error: safe.message });
  });
  const server = createServer(app);
  const streams = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  const refuse = (socket, message) => {
    const body = JSON.stringify({ error: message });
    socket.end(
      `HTTP/1.1 403 Forbidden\r\nConnection: close\r\n` +
        `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
  };
  server.on("upgrade", (req, socket, head) => {
    let pathname = "";
    try {
      pathname = new URL(req.url, "http://localhost").pathname;
    } catch {
      return socket.destroy();
    }
    if (pathname !== "/api/transcribe/stream") return socket.destroy();
    const local = new Set([
      `127.0.0.1:${req.socket.localPort}`,
      `localhost:${req.socket.localPort}`,
    ]);
    const origin = req.headers.origin;
    if (!local.has(req.headers.host) || (origin && origin !== `http://${req.headers.host}`))
      return refuse(socket, "This service accepts local requests only.");
    const rejected =
      store.state.settings.transcribeProvider !== "openai"
        ? "Select OpenAI transcription to use a live speech stream."
        : !store.key()
          ? "Add an OpenAI API key before you start transcription."
          : streams.clients.size >= 3
            ? "Three speech streams are already open. Wait before starting another."
            : "";
    req.transcriptionError = rejected;
    streams.handleUpgrade(req, socket, head, (client) =>
      streams.emit("connection", client, req),
    );
  });
  streams.on("connection", (client, req) => {
    const streamId = randomUUID();
    const sessionId = store.state.sessions[0]?.id;
    const context = { streamId, sessionId };
    let audioBytes = 0;
    const send = (message) => {
      logs.record("responses", { event: "transcription.client_event", ...context, data: message });
      if (client.readyState === 1) client.send(JSON.stringify(message));
    };
    if (req.transcriptionError) {
      logs.record("transcript", {
        event: "transcription.rejected",
        transport: "openai-realtime",
        error: req.transcriptionError,
      });
      send({ type: "error", message: req.transcriptionError });
      client.close(1008, "Transcription rejected.");
      return;
    }
    const settings = { ...store.state.settings };
    let session;
    const audioArtifact = `${streamId}.pcm`;
    logs.save(audioArtifact, Buffer.alloc(0));
    logs.record("transcript", {
      event: "audio.open", ...context, artifact: `artifacts/${audioArtifact}`,
      format: { encoding: "pcm_s16le", sampleRate: 24000, channels: 1 },
    });
    try {
      session = createRealtime({
        apiKey: store.key(),
        streamId,
        sessionId,
        model: REALTIME_MODELS.has(settings.transcribeModel)
          ? settings.transcribeModel
          : DEFAULT_TRANSCRIPTION_MODEL,
        language: settings.language,
        onDelta: ({ seq, delta }) => send({ type: "delta", seq, delta }),
        onCompleted: ({ seq, transcript }) => send({ type: "completed", seq, transcript }),
        onFailure: (message) => {
          send({ type: "error", message });
          client.close(1011, "Transcription failed.");
        },
      });
    } catch (error) {
      send({ type: "error", message: error.message });
      client.close(1008, "Transcription session rejected.");
      return;
    }
    session.ready
      .then(() => send({ type: "ready" }))
      .catch((error) => {
        send({ type: "error", message: error.message });
        client.close(1011, "Transcription unavailable.");
      });
    let finished = false;
    const end = () => {
      if (finished) return;
      finished = true;
      session.close();
      logs.record("transcript", { event: "audio.closed", ...context, bytes: audioBytes });
    };
    client.on("message", (data, isBinary) => {
      if (isBinary) {
        logs.save(audioArtifact, data, { append: true });
        logs.record("requests", {
          event: "audio.frame", ...context, artifact: `artifacts/${audioArtifact}`,
          offset: audioBytes, bytes: data.byteLength,
        });
        audioBytes += data.byteLength;
        return session.append(data);
      }
      let message;
      try {
        message = JSON.parse(data.toString());
      } catch {
        return client.close(1008, "Send JSON control messages.");
      }
      logs.record("requests", { event: "transcription.client_control", ...context, audioBytes, data: message });
      if (message?.type === "commit")
        session.commit(Number.isInteger(message.seq) ? message.seq : null);
      else if (message?.type === "stop") client.close(1000, "Client stopped.");
    });
    client.on("close", end);
    client.on("error", end);
  });
  server.requestTimeout = 10 * 60 * 1000;
  server.headersTimeout = 30000;
  let shutdownPromise;
  const shutdown = () => shutdownPromise ||= (async () => {
    logs.record("events", { event: "server.stop" });
    for (const controller of [...answering.values(), ...transcriptions]) controller.abort();
    for (const client of streams.clients) client.close(1001, "The server is closing.");
    streams.close();
    subscription.close();
    await Promise.all([agentRuntime.close(), screenRuntime.close()]);
    await Promise.allSettled([...activeTasks]);
    await logs.record("events", { event: "state.at_shutdown", state: store.publicState() });
    await logs.flush();
  })();
  server.on("close", () => { void shutdown().catch(() => console.error("The answer agent could not close its saved session.")); });
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolveListen();
    });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  await logs.record("events", {
    event: "server.start",
    url,
    logDirectory: logs.directory,
    dataDirectory: store.directory,
    sessionId: store.state.sessions[0]?.id,
    provider: store.state.settings.answerProvider,
    model:
      store.state.settings.answerProvider === "deepseek"
        ? store.state.settings.deepseekModel
        : store.state.settings.subscriptionModel,
    documents: store.state.documents.length,
  });
  return { server, shutdown, url };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  startServer()
    .then(({ server, url, shutdown }) => {
      console.log(`Ghst is available at ${url}`);
      for (const signal of ["SIGINT", "SIGTERM"])
        process.once(signal, () => {
          void shutdown().finally(() => { server.close(); server.closeAllConnections(); });
        });
    })
    .catch(() => {
      console.error(
        "Could not start Ghst. Check the port, dependency installation, and saved-data directory.",
      );
      process.exitCode = 1;
    });
}
