import { Worker } from "node:worker_threads";
import { isDeepStrictEqual } from "node:util";

const TEXT_LIMIT = 32768;
const STARTUP_MS = 15000;
const CASE_MS = 3000;
const RUNTIME = "Python 3.11 / WebAssembly";
const abortError = signal => signal?.reason instanceof Error ? signal.reason : Object.assign(new Error("Screen test execution was cancelled."), { name: "AbortError", status: 499 });
const bounded = value => String(value).slice(0, TEXT_LIMIT);

function prepare({ code, problem, cases }) {
  if (typeof code !== "string" || !code.trim() || Buffer.byteLength(code) > 65536)
    throw new Error("Screen test source must contain at most 65536 UTF-8 bytes.");
  if (!problem || !["function", "stdin"].includes(problem.ioMode))
    throw new Error("Screen tests require a function or stdin interface.");
  const entryPoint = problem.entryPoint;
  const signature = String(problem.signature || "");
  const classes = [...signature.matchAll(/^\s*class\s+([A-Za-z_]\w*)\b/gm)];
  if (problem.ioMode === "function" && !/^[A-Za-z_]\w*$/.test(entryPoint || ""))
    throw new Error("Screen tests require a valid function or method name.");
  const method = problem.ioMode === "function" && new RegExp(`^\\s*(?:async\\s+)?def\\s+${entryPoint}\\s*\\(\\s*(?:self|cls)\\b`, "m").exec(signature);
  const owner = method ? classes.filter(item => item.index < method.index).at(-1) : classes.length === 1 ? classes[0] : null;
  if (classes.length > 1 && !owner) throw new Error("Screen tests require an unambiguous class method.");
  if (!Array.isArray(cases) || cases.length < 5 || cases.length > 8)
    throw new Error("Screen tests require five to eight representative cases.");
  const prepared = cases.map(item => {
    if (!item || typeof item.label !== "string" || !item.label.trim() || Buffer.byteLength(item.label) > 240 ||
        typeof item.input !== "string" || (item.setup !== undefined && typeof item.setup !== "string"))
      throw new Error("Screen test case labels and inputs must be bounded text.");
    const setup = item.setup || "";
    const input = setup ? `${setup}\n\n# Positional arguments\n${item.input}` : item.input;
    if (input.length > TEXT_LIMIT || (problem.ioMode === "stdin" && setup))
      throw new Error("Screen test input is too large or has unsupported stdin fixtures.");
    if (Buffer.byteLength(item.input) > 8192 || Buffer.byteLength(setup) > 8192)
      throw new Error("Screen test inputs and fixtures must each contain at most 8192 UTF-8 bytes.");
    let expected;
    try { expected = problem.ioMode === "stdin" ? item.expected : JSON.stringify(item.expected); }
    catch { throw new Error("Screen test expected values must be JSON-compatible."); }
    if (typeof expected !== "string" || Buffer.byteLength(expected) > 8192 ||
        (problem.ioMode === "stdin" && typeof item.expected !== "string"))
      throw new Error("Screen test expected output must be bounded JSON or stdin text.");
    return { label: item.label, input, expected, rawInput: item.input, setup };
  });
  return { code, mode: problem.ioMode, entryPoint, className: owner?.[1] || null, cases: prepared };
}

// Each case owns a worker, so timeout termination also releases its interpreter,
// virtual filesystem and Wasm memory. Only the trusted compiled module is reused.
async function runCase(payload, module, signal) {
  if (signal?.aborted) throw abortError(signal);
  const shared = new SharedArrayBuffer(8 + TEXT_LIMIT * 2);
  const counts = new Int32Array(shared, 0, 2);
  const worker = new Worker(new URL("./screen-test-worker.js", import.meta.url), {
    workerData: { module, shared },
    env: {},
    resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
  });
  let timer;
  let abort;
  let trustedModule = module;
  let started = false;
  let result;
  try {
    result = await new Promise((resolve, reject) => {
      const finish = value => resolve(value);
      timer = setTimeout(() => finish({ error: "Python runtime startup exceeded 15 seconds.", timeout: true }), STARTUP_MS);
      abort = () => reject(abortError(signal));
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) return abort();
      worker.on("message", message => {
        if (message.type === "ready" && !started) {
          started = true;
          trustedModule = message.module;
          clearTimeout(timer);
          timer = setTimeout(() => finish({ error: "Python execution exceeded the 3 second per-case limit.", timeout: true }), CASE_MS);
          worker.postMessage(payload);
        } else if (message.type === "result") {
          finish(message);
        }
      });
      worker.once("error", error => finish({ error: `Python worker failed: ${error.message}` }));
      worker.once("exit", code => finish({ error: `Python worker exited before returning a result (exit ${code}).` }));
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    await worker.terminate();
  }
  if (signal?.aborted) throw abortError(signal);
  const decode = (index, offset) => new TextDecoder().decode(new Uint8Array(shared, offset, Atomics.load(counts, index)));
  return { ...result, module: trustedModule, stdout: decode(0, 8), stderr: decode(1, 8 + TEXT_LIMIT) };
}

/** Execute model-proposed examples, not an exhaustive or independent judge. */
export async function executeScreenTests({ code, problem, cases, signal }) {
  if (signal?.aborted) throw abortError(signal);
  const prepared = prepare({ code, problem, cases });
  const results = [];
  let module;
  for (const item of prepared.cases) {
    const result = await runCase({
      code: prepared.code, mode: prepared.mode, entryPoint: prepared.entryPoint,
      className: prepared.className, input: item.rawInput, setup: item.setup,
    }, module, signal);
    module = result.module;
    const record = { label: item.label, input: item.input, expected: item.expected, actual: "", status: "error" };
    if (prepared.mode === "stdin") record.actual = bounded(result.stdout);
    if (result.error || result.exitCode !== 0) {
      record.status = result.timeout ? "timeout" : "error";
      record.error = bounded([result.error || `Python exited with code ${result.exitCode}.`, result.stderr].filter(Boolean).join("\n"));
    } else if (prepared.mode === "stdin") {
      record.status = result.stdout === item.expected ? "passed" : "failed";
    } else {
      try {
        const response = JSON.parse(result.stdout);
        if (response.ok === true && Object.hasOwn(response, "value")) {
          record.actual = bounded(JSON.stringify(response.value));
          record.status = isDeepStrictEqual(response.value, JSON.parse(item.expected)) ? "passed" : "failed";
        } else {
          record.error = bounded([response.error || "Python returned no function result.", result.stderr].filter(Boolean).join("\n"));
        }
      } catch {
        record.actual = bounded(result.stdout);
        record.error = bounded(["Python returned an invalid or missing function result.", result.stderr].filter(Boolean).join("\n"));
      }
    }
    results.push(record);
  }
  return { runtime: RUNTIME, total: results.length, passed: results.filter(item => item.status === "passed").length, cases: results };
}
