import { appendFile, chmod, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const LOG_STREAMS = ["requests", "responses", "transcript", "events"];
const SECRET_KEY = /api[_-]?key|authorization|cookie|credential|password|secret|^(?:token|access[_-]?token|refresh[_-]?token|session[_-]?token)$/i;
const secrets = new Set();

export function registerSecrets(...values) {
  for (const value of values)
    if (typeof value === "string" && value.length >= 4) secrets.add(value);
}

function redactText(value) {
  let text = value;
  for (const secret of secrets) text = text.replaceAll(secret, "[redacted]");
  text = text
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "sk-[redacted]")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{8,}/g, "xox[redacted]");
  text = text
    .replace(/\b((?:authorization|x-api-key|api-key)\s*:\s*)(?:Basic\s+)?[^"'\r\n]+/gi, "$1[redacted]")
    .replace(/([?&](?:api[_-]?key|key|access_token|token|secret)=)[^&#\s"']+/gi, "$1[redacted]")
    .replace(/(https?:\/\/)[^/\s:@]+:[^@/\s]+@/gi, "$1[redacted]@");
  if (/^[\s]*[\[{]/.test(text)) {
    try {
      const parsed = JSON.parse(text);
      const cleaned = redact(parsed);
      if (JSON.stringify(cleaned) !== JSON.stringify(parsed)) return JSON.stringify(cleaned);
    } catch { /* Ordinary text may start with a bracket. */ }
  }
  return text;
}

export function redact(value, seen = new WeakSet()) {
  if (typeof value === "string") return redactText(value);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  let result;
  if (value instanceof Error) {
    result = redact({ name: value.name, message: value.message, stack: value.stack, status: value.status, code: value.code, cause: value.cause }, seen);
  } else if (Array.isArray(value)) {
    result = value.map(item => redact(item, seen));
  } else {
    result = {};
    for (const [key, item] of Object.entries(value))
      result[key] = SECRET_KEY.test(key) ? "[redacted]" : redact(item, seen);
  }
  seen.delete(value);
  return result;
}

export class Logger {
  constructor(directory, { clock = () => new Date(), onError } = {}) {
    this.directory = directory ? resolve(directory) : null;
    this.clock = clock;
    this.onError = onError || (error => process.stderr.write(`Ghst log write failed: ${redactText(error.message)}\n`));
    this.failures = 0;
    this.queue = Promise.resolve();
    this.runId = randomUUID();
  }

  get enabled() { return Boolean(this.directory); }

  enqueue(operation) {
    const result = this.queue.then(operation).catch(error => {
      this.failures += 1;
      try { this.onError(error); } catch { /* Reporters must not break answers. */ }
      return null;
    });
    this.queue = result;
    return result;
  }

  record(stream, payload) {
    const directory = this.directory;
    if (!directory || !LOG_STREAMS.includes(stream)) return Promise.resolve(null);
    let line;
    try {
      line = `${JSON.stringify({ ...redact(payload), time: this.clock().toISOString(), stream, runId: this.runId })}\n`;
    } catch (error) {
      return this.enqueue(() => { throw error; });
    }
    return this.enqueue(async () => {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await chmod(directory, 0o700);
      const path = join(directory, `${stream}.jsonl`);
      await appendFile(path, line, { mode: 0o600 });
      await chmod(path, 0o600);
      return path;
    });
  }

  // Binary input stays in private artifacts, outside JSON text records.
  save(name, bytes, { append = false } = {}) {
    const directory = this.directory;
    if (!directory) return Promise.resolve(null);
    if (!name || basename(name) !== name || name === "." || name === "..")
      return this.enqueue(() => { throw new Error("Invalid log artifact name."); });
    const data = Buffer.from(bytes);
    return this.enqueue(async () => {
      const artifacts = join(directory, "artifacts");
      await mkdir(artifacts, { recursive: true, mode: 0o700 });
      await chmod(directory, 0o700);
      await chmod(artifacts, 0o700);
      const path = join(artifacts, name);
      await (append ? appendFile : writeFile)(path, data, { mode: 0o600 });
      await chmod(path, 0o600);
      return `artifacts/${name}`;
    });
  }

  async flush() {
    let current;
    do { current = this.queue; await current; } while (current !== this.queue);
  }
}

export const logs = new Logger(null);

export function configureLogs(directory) {
  logs.directory = directory ? resolve(directory) : null;
  logs.runId = randomUUID();
  return logs;
}

export function projectRoot(start = dirname(fileURLToPath(import.meta.url))) {
  let directory = start;
  for (let level = 0; level < 12; level++) {
    if (existsSync(join(directory, ".git"))) return directory;
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return null;
}

export function defaultLogDirectory(env = process.env) {
  if (env.GHST_LOG_DIR) return resolve(env.GHST_LOG_DIR);
  if (env.NODE_TEST_CONTEXT) return null;
  const root = projectRoot();
  return root ? join(root, "log") : join(homedir(), ".thesis-assistant", "logs");
}
