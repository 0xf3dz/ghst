import { appendFile } from "node:fs/promises";
import { join } from "node:path";

import { logs, redact } from "./log.js";

// Keep the local diagnostic file for existing readers and mirror it into the
// durable repository log. Neither copy is rotated or silently discarded.

let queue = Promise.resolve();

export function screenLogFile(directory) {
  return join(directory, "screen.log.jsonl");
}

export function flushScreenLog() {
  return Promise.all([queue, logs.flush()]);
}

export function logScreen(directory, entry) {
  const recorded = logs.record("events", { ...entry, event: `screen.${entry.event}` });
  const line = JSON.stringify(redact({ ts: new Date().toISOString(), ...entry })) + "\n";
  queue = queue.then(async () => {
    try {
      const path = screenLogFile(directory);
      // Preserve all diagnostics, including failures and complete recognition text.
      await appendFile(path, line, { mode: 0o600 });
    } catch (error) {
      console.error("[ghst log] Cannot append screen diagnostics:", error?.message ?? error);
    }
  });
  return Promise.all([queue, recorded]);
}
