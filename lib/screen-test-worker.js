import { parentPort, workerData } from "node:worker_threads";
import { readFile } from "node:fs/promises";
import { WASI } from "@runno/wasi";
import { fetchWASIFS } from "@runno/sandbox";

const OUTPUT_LIMIT = 32768;
const MAX_PAGES = 4096; // 256 MiB, including the interpreter and Python objects.
const DENIED = 76; // WASI ENOTCAPABLE

function leb(value) {
  const bytes = [];
  do {
    const low = value & 127;
    value = Math.floor(value / 128);
    bytes.push(low | (value ? 128 : 0));
  } while (value);
  return bytes;
}

// The pinned Python 3.11.3 asset has exactly one internal, unshared memory,
// initially 160 pages with no maximum. Fail closed if the asset layout changes.
export function capPythonMemory(bytes) {
  if (bytes.length < 8 || !Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0])))
    throw new Error("Invalid Python WebAssembly header.");
  let cursor = 8;
  let memory;
  const uint = () => {
    let value = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      if (cursor >= bytes.length) throw new Error("Truncated Python WebAssembly section.");
      const byte = bytes[cursor++];
      if (shift === 28 && (byte & 240)) throw new Error("Invalid WebAssembly section length.");
      value += (byte & 127) * 2 ** shift;
      if (!(byte & 128)) return value;
    }
    throw new Error("Invalid WebAssembly integer.");
  };
  while (cursor < bytes.length) {
    const start = cursor;
    const id = bytes[cursor++];
    const size = uint();
    const end = cursor + size;
    if (end > bytes.length) throw new Error("Truncated Python WebAssembly module.");
    if (id === 5) {
      if (memory || uint() !== 1 || uint() !== 0 || uint() !== 160 || cursor !== end)
        throw new Error("Unexpected Python WebAssembly memory layout.");
      memory = { start, end };
    }
    cursor = end;
  }
  if (!memory) throw new Error("Python WebAssembly memory section is missing.");
  const limits = [1, 1, ...leb(160), ...leb(MAX_PAGES)];
  return Buffer.concat([bytes.subarray(0, memory.start), Buffer.from([5, ...leb(limits.length), ...limits]), bytes.subarray(memory.end)]);
}

function script(payload) {
  return `import json as _json
import sys as _sys
import io as _io
import typing as _typing

_payload = _json.loads(${JSON.stringify(JSON.stringify(payload))})
_original_stdout = _sys.stdout
_scope = {"__name__": "__main__", **{name: getattr(_typing, name) for name in ("Any", "List", "Optional", "Dict", "Tuple", "Set", "Union", "Iterable", "Sequence")}}
_seen = set()
_count = 0

def _normalize(value, depth=0):
    global _count
    _count += 1
    if depth > 64 or _count > 4096:
        raise ValueError("Return value exceeds the supported depth or node count")
    if value is None or isinstance(value, (str, bool)):
        return value
    if isinstance(value, int):
        if abs(value) > 9007199254740991:
            raise ValueError("Integer return value exceeds exact JSON number range")
        return value
    if isinstance(value, float):
        return value
    identity = id(value)
    if identity in _seen:
        raise ValueError("Cyclic return values are not supported")
    _seen.add(identity)
    try:
        if isinstance(value, (tuple, list)):
            return [_normalize(item, depth + 1) for item in value]
        if isinstance(value, dict):
            if any(not isinstance(key, str) for key in value):
                raise TypeError("Return dictionaries must have string keys for JSON comparison")
            return {key: _normalize(item, depth + 1) for key, item in value.items()}
        if hasattr(value, "val") and hasattr(value, "left") and hasattr(value, "right"):
            queue = [value]
            result = []
            visited = set()
            cursor = 0
            while cursor < len(queue):
                node = queue[cursor]
                cursor += 1
                if node is None:
                    result.append(None)
                    continue
                if id(node) in visited or len(visited) >= 4096:
                    raise ValueError("Tree return value is cyclic or too large")
                visited.add(id(node))
                result.append(_normalize(node.val, depth + 1))
                queue.extend((node.left, node.right))
            while result and result[-1] is None:
                result.pop()
            return result
        if hasattr(value, "val") and hasattr(value, "next"):
            result = []
            visited = set()
            node = value
            while node is not None:
                if id(node) in visited or len(visited) >= 4096:
                    raise ValueError("Linked-list return value is cyclic or too large")
                visited.add(id(node))
                result.append(_normalize(node.val, depth + 1))
                node = node.next
            return result
        raise TypeError("Unsupported return shape: " + type(value).__name__)
    finally:
        _seen.remove(identity)

if _payload["mode"] == "stdin":
    _sys.stdin = _io.TextIOWrapper(_io.BytesIO(_payload["input"].encode("utf-8")), encoding="utf-8")
    exec(compile(_payload["code"], "solution.py", "exec"), _scope)
else:
    _sys.stdout = _sys.stderr
    try:
        if _payload["setup"]:
            exec(compile(_payload["setup"], "fixtures.py", "exec"), _scope)
        exec(compile(_payload["code"], "solution.py", "exec"), _scope)
        _args = eval(compile(_payload["input"], "arguments.py", "eval"), _scope)
        if not isinstance(_args, (list, tuple)):
            raise TypeError("Function input must evaluate to positional arguments in a list or tuple")
        if _payload["className"]:
            _target = getattr(_scope[_payload["className"]](), _payload["entryPoint"])
        else:
            _target = _scope[_payload["entryPoint"]]
        _value = _normalize(_target(*_args))
        _response = _json.dumps({"ok": True, "value": _value}, allow_nan=False, ensure_ascii=False)
    except BaseException as _error:
        _response = _json.dumps({"ok": False, "error": type(_error).__name__ + ": " + str(_error)[:2048]}, ensure_ascii=False)
    _original_stdout.write(_response)
    _original_stdout.flush()
`;
}

// Override writes before calling the library: its fd_allocate/pwrite/set_size
// allocate host buffers outside Wasm's memory cap. No guest file mutation is
// permitted, including metadata, renumbering, creation and truncation.
export function restrictWASI(wasi, shared) {
  const imports = wasi.getImportObject();
  const counts = new Int32Array(shared, 0, 2);
  const output = [new Uint8Array(shared, 8, OUTPUT_LIMIT), new Uint8Array(shared, 8 + OUTPUT_LIMIT, OUTPUT_LIMIT)];
  const open = new Set([3]);
  for (const syscalls of Object.values(imports)) {
    const originalOpen = syscalls.path_open;
    const originalClose = syscalls.fd_close;
    syscalls.path_open = (...args) => {
      const [, , , length, flags, rights, , fdflags, resultPointer] = args;
      if (length > 4096 || (flags & 13) || (fdflags & 1) || (rights & (1n << 6n))) return DENIED;
      if (open.size >= 128) throw new Error("Python virtual file descriptor limit exceeded.");
      const result = originalOpen(...args);
      if (result === 0) open.add(new DataView(wasi.memory.buffer).getUint32(resultPointer, true));
      return result;
    };
    syscalls.fd_close = fd => {
      const result = originalClose(fd);
      if (result === 0) open.delete(fd);
      return result;
    };
    const originalStat = syscalls.path_filestat_get;
    syscalls.path_filestat_get = (fd, flags, pointer, length, resultPointer) => {
      if (length > 4096) return DENIED;
      return originalStat(fd, flags, pointer, length, resultPointer);
    };
    for (const name of ["fd_allocate", "fd_pwrite", "fd_filestat_set_size", "fd_filestat_set_times", "fd_renumber",
      "path_create_directory", "path_filestat_set_times", "path_link", "path_remove_directory", "path_rename", "path_symlink", "path_unlink_file"])
      syscalls[name] = () => DENIED;
    for (const name of Object.keys(syscalls)) if (name.startsWith("sock_")) syscalls[name] = () => DENIED;
    for (const name of ["fd_read", "fd_pread"]) {
      const original = syscalls[name];
      syscalls[name] = (fd, pointer, length, ...rest) => {
        if (length > 1024) throw new Error("Python I/O vector limit exceeded.");
        return original(fd, pointer, length, ...rest);
      };
    }
    syscalls.fd_write = (fd, pointer, length, resultPointer) => {
      if (fd !== 1 && fd !== 2) return DENIED;
      if (length > 1024) throw new Error("Python I/O vector limit exceeded.");
      const view = new DataView(wasi.memory.buffer);
      const index = fd - 1;
      let written = 0;
      for (let i = 0; i < length; i++) {
        const start = view.getUint32(pointer + i * 8, true);
        const size = view.getUint32(pointer + i * 8 + 4, true);
        const used = Atomics.load(counts, 0) + Atomics.load(counts, 1);
        if (size > OUTPUT_LIMIT - used) throw new Error("Python combined stdout/stderr exceeded the 32768 byte output limit.");
        const offset = Atomics.load(counts, index);
        output[index].set(new Uint8Array(wasi.memory.buffer, start, size), offset);
        Atomics.store(counts, index, offset + size);
        written += size;
      }
      view.setUint32(resultPointer, written, true);
      return 0;
    };
  }
  return imports;
}

async function initializeWorker() {
  const assetRoot = new URL("./langs/", import.meta.resolve("@runno/sandbox"));
  const module = workerData.module || await WebAssembly.compile(capPythonMemory(await readFile(new URL("python-3.11.3.wasm", assetRoot))));
  for (const entry of WebAssembly.Module.imports(module)) {
    if (entry.kind !== "function" || entry.module !== "wasi_snapshot_preview1")
      throw new Error("Python runtime has an unsupported non-WASI import.");
  }
  const fs = await fetchWASIFS(new URL("python-3.11.3.tar.gz", assetRoot).href);
  parentPort.once("message", async payload => {
    try {
      const now = new Date(0);
      fs["/screen-test.py"] = { path: "/screen-test.py", mode: "string", content: script(payload), timestamps: { access: now, modification: now, change: now } };
      const wasi = new WASI({
        fs, args: ["python", "-B", "-u", "-X", "utf8", "/screen-test.py"],
        env: {},
        stdin: () => null, stdout: () => {}, stderr: () => {}, isTTY: false,
        // The library accumulates syscall diagnostics unless this callback drains
        // them. Do not forward guest-derived diagnostic objects to the parent.
        debug: () => undefined,
      });
      const imports = restrictWASI(wasi, workerData.shared);
      for (const entry of WebAssembly.Module.imports(module)) {
        if (typeof imports[entry.module]?.[entry.name] !== "function")
          throw new Error("Python runtime requested an unsupported WASI syscall.");
      }
      const instance = await WebAssembly.instantiate(module, imports);
      const { exitCode } = wasi.start({ module, instance });
      parentPort.postMessage({ type: "result", exitCode });
    } catch (error) {
      parentPort.postMessage({ type: "result", error: String(error.message || error).slice(0, OUTPUT_LIMIT) });
    }
  });
  parentPort.postMessage({ type: "ready", module });
}

if (parentPort) initializeWorker().catch(error => {
  parentPort.postMessage({ type: "result", error: `Python runtime could not start: ${String(error.message || error).slice(0, 2048)}` });
});
