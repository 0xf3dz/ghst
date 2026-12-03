import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { WASI } from "@runno/wasi";
import { executeScreenTests } from "./screen-test-runner.js";
import { capPythonMemory, restrictWASI } from "./screen-test-worker.js";

const problem = { ioMode: "function", entryPoint: "solve", signature: "def solve(value):" };
const casesFor = values => values.map((value, index) => ({ label: `Case ${index + 1}`, input: JSON.stringify([value]), expected: value }));
const options = { timeout: 120000 };

test("Python Wasm executes all proposed cases, preserving wrong answers and exceptions", options, async () => {
  const cases = casesFor([1, 2, 3, 4, 5]);
  cases[1].expected = 99;
  const report = await executeScreenTests({
    problem, cases,
    code: "def solve(value):\n    if value == 3:\n        raise ValueError('case three')\n    return sum([value, 0])\n",
  });
  assert.match(report.runtime, /Python.*WebAssembly/);
  assert.equal(report.total, 5);
  assert.equal(report.passed, 3);
  assert.deepEqual(report.cases.map(item => item.status), ["passed", "failed", "error", "passed", "passed"]);
  assert.equal(report.cases[1].actual, "2");
  assert.match(report.cases[2].error, /ValueError: case three/);
});

test("fresh interpreters isolate mutable defaults and class state between cases", options, async () => {
  const report = await executeScreenTests({
    problem: { ...problem, signature: "class Solution:\n    def solve(self, value):" },
    code: "class Solution:\n    seen = []\n    def solve(self, value):\n        self.seen.append(value)\n        return (len(self.seen), sorted([value, -value]))\n",
    cases: [1, 2, 3, 4, 5].map(value => ({ label: `Isolated ${value}`, input: `[${value}]`, expected: [1, [-value, value]] })),
  });
  assert.equal(report.passed, 5, JSON.stringify(report.cases));
});

test("LeetCode annotations and required helper classes do not require solution imports", options, async () => {
  const report = await executeScreenTests({
    problem: { ioMode: "function", entryPoint: "solve", signature: "class Box:\n    def __init__(self, value):\nclass Solution:\n    def solve(self, value: Optional[Box]) -> List[int]:" },
    code: "class Box:\n    def __init__(self, value):\n        self.val = value\nclass Solution:\n    def solve(self, value: Optional[Box]) -> List[int]:\n        return [value.val] if value is not None else []\n",
    cases: [0, 1, 2, 3, 4].map(value => ({ label: `Annotated ${value}`, input: `[Box(${value})]`, expected: [value] })),
  });
  assert.equal(report.passed, 5, JSON.stringify(report.cases));
});

test("stdin captures exact Unicode text without trimming or normalizing output", options, async () => {
  const values = ["héllo", "世界", "a  b", "", "last"];
  const report = await executeScreenTests({
    problem: { ioMode: "stdin" }, code: "print(input())\n",
    cases: values.map((value, index) => ({ label: `Text ${index}`, input: `${value}\n`, expected: index === 2 ? "a b\n" : `${value}\n` })),
  });
  assert.equal(report.total, 5);
  assert.equal(report.passed, 4, JSON.stringify(report.cases));
  assert.equal(report.cases[1].actual, "世界\n");
  assert.equal(report.cases[2].actual, "a  b\n");
  assert.equal(report.cases[2].status, "failed");
});

test("a timed-out case, output overflow and memory exhaustion do not omit later cases", options, async () => {
  const report = await executeScreenTests({
    problem, cases: casesFor([0, 1, 2, 3, 4]),
    code: "def solve(value):\n    if value == 0:\n        while True:\n            pass\n    if value == 1:\n        print('x' * 40000)\n    if value == 2:\n        return bytearray(300 * 1024 * 1024)\n    return value\n",
  });
  assert.equal(report.total, 5);
  assert.deepEqual(report.cases.map(item => item.status), ["timeout", "error", "error", "passed", "passed"]);
  assert.match(report.cases[1].error, /output limit/);
  assert.match(report.cases[2].error, /MemoryError|exited|memory/i);
  for (const item of report.cases) {
    assert.ok(item.actual.length <= 32768);
    assert.ok((item.error || "").length <= 32768);
  }
});

test("guest imports cannot expose host files, credentials, commands, sockets or writable files", options, async () => {
  // Imports intentionally bypass the model policy here: Wasm, not Python source
  // filtering, must enforce the host boundary even after an import escape.
  const code = `import os

def solve(value):
    if value == 0:
        try:
            open('/etc/passwd').read()
        except OSError:
            return True
        return False
    if value == 1:
        return 'GHST_RUNNER_HOST_SECRET' not in os.environ
    if value == 2:
        try:
            with open('/escape.txt', 'w') as handle:
                handle.write('forbidden')
        except OSError:
            return True
        return False
    if value == 3:
        try:
            import socket
            socket.socket().connect(('127.0.0.1', 80))
        except (OSError, ImportError, AttributeError):
            return True
        return False
    try:
        return os.system('true') != 0
    except (OSError, AttributeError):
        return True
`;
  const previous = process.env.GHST_RUNNER_HOST_SECRET;
  process.env.GHST_RUNNER_HOST_SECRET = "must-not-reach-the-guest";
  try {
    const report = await executeScreenTests({ problem, code, cases: casesFor([0, 1, 2, 3, 4]).map(item => ({ ...item, expected: true })) });
    assert.equal(report.passed, 5, JSON.stringify(report.cases));
  } finally {
    if (previous === undefined) delete process.env.GHST_RUNNER_HOST_SECRET;
    else process.env.GHST_RUNNER_HOST_SECRET = previous;
  }
});

test("fixture setup is executed and displayed, with linked lists and trees normalized", options, async () => {
  const setup = "class Node:\n    def __init__(self, val, next=None):\n        self.val = val\n        self.next = next\nclass Tree:\n    def __init__(self, val, left=None, right=None):\n        self.val = val\n        self.left = left\n        self.right = right\n";
  const cases = [
    { input: "[Node(1, Node(2))]", expected: [1, 2] },
    { input: "[Node(3)]", expected: [3] },
    { input: "[Tree(4, None, Tree(5))]", expected: [4, null, 5] },
    { input: "[Tree(6)]", expected: [6] },
    { input: "[None]", expected: null },
  ].map((item, index) => ({ ...item, setup, label: `Fixture ${index}` }));
  const report = await executeScreenTests({ problem, code: "def solve(value):\n    return value\n", cases });
  assert.equal(report.passed, 5, JSON.stringify(report.cases));
  assert.ok(report.cases.every(item => item.input.includes(setup)));
});

test("unsupported return shapes are errors rather than invented passing results", options, async () => {
  const report = await executeScreenTests({
    problem, cases: casesFor([0, 1, 2, 3, 4]),
    code: "def solve(value):\n    if value == 0:\n        return {1, 2}\n    if value == 1:\n        return 9007199254740993\n    if value == 2:\n        items = []\n        items.append(items)\n        return items\n    if value == 3:\n        return float('nan')\n    return value\n",
  });
  assert.deepEqual(report.cases.map(item => item.status), ["error", "error", "error", "error", "passed"]);
  assert.match(report.cases[0].error, /Unsupported return shape/);
  assert.match(report.cases[1].error, /exact JSON number/);
  assert.match(report.cases[2].error, /Cyclic/);
});

test("cancellation rejects with the caller's original reason and stops the worker", options, async () => {
  const reason = Object.assign(new Error("generation replaced"), { status: 499 });
  const controller = new AbortController();
  controller.abort(reason);
  await assert.rejects(executeScreenTests({ problem, code: "def solve(value):\n    return value\n", cases: casesFor([0, 1, 2, 3, 4]), signal: controller.signal }), error => error === reason);
  const active = new AbortController();
  const pending = executeScreenTests({ problem, code: "def solve(value):\n    while True:\n        pass\n", cases: casesFor([0, 1, 2, 3, 4]), signal: active.signal });
  const timer = setTimeout(() => active.abort(reason), 2000);
  try { await assert.rejects(pending, error => error === reason); }
  finally { clearTimeout(timer); }
});

test("the pinned runtime memory is bounded and changed memory layouts fail closed", async () => {
  const root = new URL("./langs/", import.meta.resolve("@runno/sandbox"));
  const bytes = await readFile(new URL("python-3.11.3.wasm", root));
  const patched = capPythonMemory(bytes);
  const module = await WebAssembly.compile(patched);
  assert.ok(WebAssembly.Module.imports(module).every(item => item.kind === "function" && item.module === "wasi_snapshot_preview1"));
  assert.throws(() => capPythonMemory(patched), /memory layout/);
  assert.throws(() => capPythonMemory(bytes.subarray(0, 100)), /Truncated/);
  const tiny = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0, 5, 4, 1, 0, 160, 1, 7, 10, 1, 6, 109, 101, 109, 111, 114, 121, 2, 0]);
  const instance = await WebAssembly.instantiate(capPythonMemory(tiny));
  assert.equal(instance.instance.exports.memory.grow(4096 - 160), 160);
  assert.throws(() => instance.instance.exports.memory.grow(1), RangeError);
});

test("WASI guards reject all host-buffer-growing file writes before library allocation", () => {
  const wasi = new WASI({ fs: {}, debug: () => undefined });
  wasi.memory = new WebAssembly.Memory({ initial: 1, maximum: 1 });
  const shared = new SharedArrayBuffer(8 + 32768 * 2);
  const calls = restrictWASI(wasi, shared).wasi_snapshot_preview1;
  for (const name of ["fd_allocate", "fd_pwrite", "fd_filestat_set_size", "fd_renumber", "path_create_directory", "path_rename", "path_link", "sock_send"])
    assert.equal(calls[name](10, 0n, 2n ** 62n), 76, name);
  assert.equal(calls.fd_write(10, 0, 0, 0), 76);
  assert.equal(calls.path_open(3, 0, 0, 0, 1, 0n, 0n, 0, 0), 76);
  assert.throws(() => calls.fd_read(0, 0, 1025, 0), /vector limit/);
  const view = new DataView(wasi.memory.buffer);
  view.setUint32(0, 16, true);
  view.setUint32(4, 32769, true);
  assert.throws(() => calls.fd_write(1, 0, 1, 8), /output limit/);
  assert.equal(new Int32Array(shared, 0, 2)[0], 0);
});
