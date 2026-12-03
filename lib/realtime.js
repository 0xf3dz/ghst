import { randomUUID } from "node:crypto";
import { HttpError } from "./store.js";
import { logs } from "./log.js";

// OpenAI realtime transcription. Audio is mono 16-bit PCM at 24 kHz.
const REALTIME_URL = "wss://api.openai.com/v1/realtime?intent=transcription";
const REALTIME_RATE = 24000;
export const REALTIME_MODELS = new Set(["gpt-live-transcribe", "gpt-transcribe"]);
export const DEFAULT_TRANSCRIPTION_MODEL = "gpt-live-transcribe";

function withoutAudio(value) {
  if (Array.isArray(value)) return value.map(withoutAudio);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    key === "audio" && typeof item === "string"
      ? [key, { bytes: Buffer.byteLength(item, "base64"), storedSeparately: true }]
      : [key, withoutAudio(item)]));
}

// One upstream session. Audio arrives as complete PCM16 frames; a commit closes
// the current turn and the transcript arrives as deltas and a completed event.
export class RealtimeTranscription {
  constructor({
    apiKey,
    model = DEFAULT_TRANSCRIPTION_MODEL,
    language = "",
    onDelta = () => {},
    onCompleted = () => {},
    onFailure = () => {},
    WebSocketImpl = globalThis.WebSocket,
    url = REALTIME_URL,
    streamId = randomUUID(),
    sessionId,
    requestId,
  }) {
    if (!REALTIME_MODELS.has(model))
      throw new HttpError(400, "Choose a supported transcription model in Settings.");
    if (!apiKey) throw new HttpError(400, "Add an OpenAI API key before you start transcription.");
    if (typeof WebSocketImpl !== "function")
      throw new HttpError(500, "This Node version cannot open a speech stream.");
    this.onDelta = onDelta;
    this.onCompleted = onCompleted;
    this.onFailure = onFailure;
    this.streamId = streamId;
    this.logContext = { streamId, sessionId, requestId, transport: "openai-realtime" };
    this.sentBytes = 0;
    this.sentFrames = 0;
    this.receivedFrames = 0;
    logs.record("transcript", {
      event: "transcription.open",
      ...this.logContext,
      endpoint: url,
      model,
      language: language || null,
    });
    this.closed = false;
    this.commits = [];
    this.sequences = new Map();
    try {
      this.socket = new WebSocketImpl(url, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
    } catch (error) {
      logs.record("transcript", { event: "transcription.connect.error", ...this.logContext, error: error?.message ?? String(error) });
      throw error;
    }
    this.session = {
      type: "transcription",
      audio: {
        input: {
          format: { type: "audio/pcm", rate: REALTIME_RATE },
          transcription: { model, ...(language ? { language } : {}) },
          turn_detection: null,
        },
      },
    };
    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.ready.catch(() => {});
    this.queue = [];
    this.socket.onopen = () => {
      this.send({ type: "session.update", session: this.session });
      const queued = this.queue;
      this.queue = [];
      for (const { message, metadata } of queued) this.send(message, metadata);
    };
    this.socket.onmessage = (event) => this.receive(event.data);
    this.socket.onclose = (event) => {
      logs.record("transcript", {
        event: "transcription.closed", ...this.logContext,
        code: event?.code, reason: event?.reason, wasClean: event?.wasClean,
        pendingFrames: this.queue.length, pendingCommits: this.commits,
        audioBytes: this.sentBytes,
      });
      this.closed = true;
      this.rejectReady(new HttpError(502, "The speech stream closed before it was ready."));
      if (this.opened && !this.closing)
        this.onFailure("The speech stream closed. Start listening to reconnect.");
    };
    this.socket.onerror = (event) => {
      logs.record("transcript", {
        event: "transcription.socket.error", ...this.logContext,
        error: event?.error?.message ?? event?.message ?? "The speech WebSocket failed.",
      });
      this.rejectReady(
        new HttpError(502, "Could not connect to OpenAI for live transcription. Check your network connection."),
      );
    };
  }

  send(message, metadata = {}) {
    if (this.closed) {
      logs.record("transcript", { event: "transcription.send.dropped", ...this.logContext, message: withoutAudio(message), ...metadata });
      return;
    }
    if (this.socket.readyState !== 1) {
      if (this.queue.length >= 512) {
        logs.record("transcript", { event: "transcription.queue.overflow", ...this.logContext, pendingFrames: this.queue.length, message: withoutAudio(message), ...metadata });
        this.onFailure("The speech stream did not open. Start listening to reconnect.");
        this.close();
        return;
      }
      this.queue.push({ message, metadata });
      return;
    }
    const raw = JSON.stringify(message);
    const audioBytes = typeof message.audio === "string" ? Buffer.byteLength(message.audio, "base64") : 0;
    const frameIndex = this.sentFrames++;
    logs.record("transcript", {
      event: "transcription.outbound", ...this.logContext, frameIndex,
      ...metadata, audioByteOffset: this.sentBytes, audioBytes,
      ...(audioBytes ? { message: withoutAudio(message) } : { raw }),
    });
    try {
      this.socket.send(raw);
      this.sentBytes += audioBytes;
    } catch (error) {
      logs.record("transcript", { event: "transcription.send.error", ...this.logContext, frameIndex, error: error?.message ?? String(error) });
      throw error;
    }
  }

  receive(raw) {
    let message;
    const text = typeof raw === "string" ? raw : raw.toString();
    const frameIndex = this.receivedFrames++;
    try {
      message = JSON.parse(text);
    } catch (error) {
      logs.record("transcript", {
        event: "transcription.inbound.invalid", ...this.logContext, frameIndex,
        raw: text, error: error?.message ?? String(error),
      });
      return;
    }
    logs.record("transcript", {
      event: "transcription.inbound", ...this.logContext, frameIndex,
      message: withoutAudio(message),
      seq: this.sequences.get(message?.item_id) ?? (message?.type === "input_audio_buffer.committed" ? this.commits[0] : null),
    });
    if (!message || typeof message !== "object") return;
    switch (message.type) {
      case "session.updated":
        this.opened = true;
        this.resolveReady();
        return;
      case "input_audio_buffer.committed": {
        const seq = this.commits.shift();
        if (seq !== undefined && message.item_id)
          this.sequences.set(message.item_id, seq);
        return;
      }
      case "conversation.item.input_audio_transcription.delta":
        this.onDelta({
          seq: this.sequences.get(message.item_id) ?? null,
          delta: typeof message.delta === "string" ? message.delta : "",
        });
        return;
      case "conversation.item.input_audio_transcription.completed": {
        const seq = this.sequences.get(message.item_id) ?? null;
        this.sequences.delete(message.item_id);
        const transcript =
          typeof message.transcript === "string" ? message.transcript.trim() : "";
        logs.record("transcript", {
          event: "transcription.segment",
          ...this.logContext,
          seq,
          text: transcript,
        });
        this.onCompleted({ seq, transcript });
        return;
      }
      case "conversation.item.input_audio_transcription.failed": {
        this.sequences.delete(message.item_id);
        const detail = message.error?.message
          ? `Transcription failed: ${message.error.message}`
          : "OpenAI could not transcribe this speech segment.";
        logs.record("transcript", {
          event: "transcription.error",
          ...this.logContext,
          error: detail,
        });
        this.onFailure(detail);
        return;
      }
      case "error": {
        const detail =
          typeof message.error?.message === "string"
            ? `Transcription failed: ${message.error.message}`
            : "OpenAI reported a speech stream error.";
        logs.record("transcript", {
          event: "transcription.error",
          ...this.logContext,
          error: detail,
        });
        this.onFailure(detail);
        return;
      }
      default:
        return;
    }
  }

  append(bytes) {
    if (!bytes?.byteLength || this.closed) return;
    this.send({
      type: "input_audio_buffer.append",
      audio: Buffer.from(bytes.buffer ?? bytes, bytes.byteOffset ?? 0, bytes.byteLength).toString("base64"),
    });
  }

  commit(seq = null) {
    if (this.closed) return;
    this.commits.push(seq);
    this.send({ type: "input_audio_buffer.commit" }, { seq });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.closing = true;
    logs.record("transcript", {
      event: "transcription.close", ...this.logContext,
      pendingFrames: this.queue.length, pendingCommits: this.commits, audioBytes: this.sentBytes,
    });
    try {
      this.socket.close();
    } catch (error) {
      logs.record("transcript", { event: "transcription.close.error", ...this.logContext, error: error?.message ?? String(error) });
    }
  }
}
