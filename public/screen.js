const $ = (selector) => document.querySelector(selector);
const SAMPLE_WIDTH = 320;
const SAMPLE_HEIGHT = 180;
const STABLE_MS = 1100;
const REINSPECT_MS = 30000;
const MAX_FRAME_LENGTH = 8 * 1024 * 1024;

function normalizedFrameText(text) {
  if (typeof text !== "string" || text.length > 128 * 1024) return null;
  return text.split(/\r?\n/).map(line => line.replace(/[ \t]+/g, " ").trim())
    .filter(line => line && !/^(?:(?:time(?: left| remaining)?|remaining(?: time)?)\s*:?\s*)?\d{1,2}:\d{2}(?::\d{2})?(?:\.\d{1,3})?(?:\s+(?:left|remaining))?$/i.test(line))
    .join("\n");
}

// OCR preserves small statement/signature edits; pixel changes cover nontext content.
function materiallyDifferent(left, right) {
  if (!left || left.aspect !== right.aspect) return true;
  if (left.text !== right.text) return true;
  const tiles = new Uint16Array(16 * 12);
  let changed = 0;
  for (let y = 0; y < SAMPLE_HEIGHT; y++) {
    for (let x = 0; x < SAMPLE_WIDTH; x++) {
      const index = y * SAMPLE_WIDTH + x;
      if (Math.abs(left.pixels[index] - right.pixels[index]) < 18) continue;
      changed++;
      tiles[Math.floor(y / 15) * 16 + Math.floor(x / 20)]++;
    }
  }
  let changedTiles = 0;
  for (const count of tiles) if (count >= 12) changedTiles++;
  return changed >= 300 && changedTiles >= 4;
}

function validSolution(value) {
  return value && typeof value.id === "string" && typeof value.problemKey === "string" &&
    typeof value.code === "string" && value.code.trim() && value.code.length <= 256 * 1024 &&
    typeof value.createdAt === "string";
}

function validTestReport(report) {
  const boundedText = (value, limit) => typeof value === "string" && value.length <= limit;
  if (!report || !boundedText(report.runtime, 256) || !report.runtime.trim() ||
      !Array.isArray(report.cases) || report.cases.length < 5 || report.cases.length > 8 ||
      !Number.isSafeInteger(report.total) || report.total !== report.cases.length ||
      !Number.isSafeInteger(report.passed) || report.passed < 0 || report.passed > report.total)
    return false;
  return report.cases.every(test => test && boundedText(test.label, 1024) &&
    boundedText(test.input, 256 * 1024) && boundedText(test.expected, 256 * 1024) &&
    boundedText(test.actual, 256 * 1024) &&
    ["passed", "failed", "error", "timeout"].includes(test.status) &&
    (test.error === undefined || boundedText(test.error, 64 * 1024))) &&
    report.passed === report.cases.filter(test => test.status === "passed").length;
}

export function createScreenWorkspace() {
  const desktop = window.desktop;
  const available = ["getScreenSettings", "listScreenDisplays", "setScreenSettings", "startScreenVideo",
    "stopScreenVideo", "onScreenVideo", "onScreenVideoError"].every(name => typeof desktop?.[name] === "function");
  const canvas = document.createElement("canvas");
  canvas.width = SAMPLE_WIDTH;
  canvas.height = SAMPLE_HEIGHT;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  const history = new Map();
  let sessionId = null;
  let settings = null;
  let initialized = false;
  let running = false;
  let generation = 0;
  let revision = 0;
  let lastSequence = -1;
  let candidate = null;
  let rawFrame = null;
  let decoding = false;
  let request = null;
  let wakeTimer = null;
  let retryAt = 0;
  let failures = 0;
  let settledRevision = -1;
  let lastInspectedSequence = -1;
  let reinspectAt = 0;
  let pendingResult = null;
  let currentSolution = null;
  let selectedId = null;
  let unsubscribeFrame = null;
  let unsubscribeError = null;
  let nativeQueue = Promise.resolve();
  const codePane = $("#screen-code-pane");
  const codeNode = $("#screen-code");
  const measureContext = document.createElement("canvas").getContext("2d");
  let fitFrame = null;
  let measuredCode = null;
  let measuredFont = null;
  let widestLine = 0;
  let renderedReport = null;
  let renderedSolutionId = null;
  let renderedCreatedAt = null;

  function fitCode() {
    fitFrame = null;
    if ($("#screen-workspace").hidden || !codePane.clientWidth) return;
    const style = getComputedStyle(codePane);
    const width = codePane.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const height = codePane.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    if (width <= 0 || height <= 0) return;
    const font = `14px ${style.fontFamily}`;
    if (measuredCode !== codeNode.textContent || measuredFont !== font) {
      measuredCode = codeNode.textContent;
      measuredFont = font;
      measureContext.font = font;
      widestLine = 0;
      for (const line of measuredCode.split(/\r?\n/)) {
        // Four spaces per tab conservatively cover the pane's four-column tab stops.
        widestLine = Math.max(widestLine, measureContext.measureText(line.replace(/\t/g, "    ")).width);
      }
    }
    const base = Math.min(14, Math.max(12, 11 + width / 600 + height / 300));
    const fitted = widestLine ? Math.min(base, (width - 2) * 14 / widestLine) : base;
    const size = Math.max(10, Math.floor(fitted * 10) / 10);
    const value = `${size}px`;
    if (codePane.style.fontSize !== value) codePane.style.fontSize = value;
  }

  function scheduleCodeFit() {
    if (fitFrame === null && !$("#screen-workspace").hidden)
      fitFrame = requestAnimationFrame(fitCode);
  }

  function renderTests(solution) {
    const panel = $("#screen-tests");
    panel.hidden = !solution;
    const report = validTestReport(solution?.testReport) ? solution.testReport : null;
    const unchangedReport = renderedReport === report || (renderedReport && report &&
      renderedReport.runtime === report.runtime && renderedReport.total === report.total &&
      renderedReport.passed === report.passed && report.cases.every((test, index) => {
        const previous = renderedReport.cases[index];
        return previous && test.label === previous.label && test.input === previous.input &&
          test.expected === previous.expected && test.actual === previous.actual &&
          test.status === previous.status && test.error === previous.error;
      }));
    if (renderedSolutionId === (solution?.id ?? null) &&
        renderedCreatedAt === (solution?.createdAt ?? null) && unchangedReport) return;
    renderedSolutionId = solution?.id ?? null;
    renderedCreatedAt = solution?.createdAt ?? null;
    renderedReport = report;
    panel.scrollTop = 0;
    const list = $("#screen-test-cases");
    list.replaceChildren();
    const summary = $("#screen-test-summary");
    if (!solution) {
      summary.textContent = "";
      return;
    }
    if (!report) {
      summary.textContent = "Executed test report unavailable or invalid. No pass result can be shown.";
      return;
    }
    const counts = { failed: 0, error: 0, timeout: 0 };
    for (const test of report.cases) {
      if (test.status !== "passed") counts[test.status]++;
    }
    summary.textContent = `${report.passed}/${report.total} passed · ${counts.failed} failed · ${counts.error} errors · ${counts.timeout} timeouts · Runtime: ${report.runtime}`;
    const items = report.cases.map((test, index) => {
      const item = document.createElement("li");
      item.className = "screen-test-case";
      item.dataset.status = test.status;
      const heading = document.createElement("h3");
      heading.textContent = `${test.label || `Case ${index + 1}`} — ${test.status}`;
      const fields = document.createElement("dl");
      const values = [["Input", test.input], ["Expected", test.expected], ["Actual", test.actual]];
      if (test.error !== undefined) values.push(["Error", test.error]);
      for (const [label, value] of values) {
        const term = document.createElement("dt");
        term.textContent = label;
        const description = document.createElement("dd");
        const text = document.createElement("pre");
        text.textContent = value === "" ? "(empty)" : value;
        description.append(text);
        fields.append(term, description);
      }
      item.append(heading, fields);
      return item;
    });
    list.replaceChildren(...items);
  }

  const codeObserver = new ResizeObserver(scheduleCodeFit);
  codeObserver.observe(codePane);
  window.addEventListener("resize", scheduleCodeFit);
  window.addEventListener("pagehide", () => {
    codeObserver.disconnect();
    window.removeEventListener("resize", scheduleCodeFit);
    if (fitFrame !== null) cancelAnimationFrame(fitFrame);
    fitFrame = null;
  });
  window.addEventListener("pageshow", () => {
    codeObserver.observe(codePane);
    window.addEventListener("resize", scheduleCodeFit);
    scheduleCodeFit();
  });
  document.fonts.ready.then(() => {
    measuredFont = null;
    scheduleCodeFit();
  });

  function nativeOperation(operation) {
    const next = nativeQueue.then(operation, operation);
    nativeQueue = next.catch(() => {});
    return next;
  }

  function status(message, error = false) {
    $("#screen-status").textContent = message;
    $("#screen-status").dataset.error = String(error);
  }

  function showScreen(enabled) {
    $("#screen-workspace").hidden = !enabled;
    $("#conversation-workspace").hidden = enabled;
    $("#screen-view-button").setAttribute("aria-pressed", String(enabled));
    $("#conversation-view-button").setAttribute("aria-pressed", String(!enabled));
    document.body.classList.toggle("screen-mode", enabled);
    if (enabled) scheduleCodeFit();
    else if (fitFrame !== null) {
      cancelAnimationFrame(fitFrame);
      fitFrame = null;
    }
  }

  function orderedHistory() {
    return [...history.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  function renderCode() {
    const solution = selectedId ? history.get(selectedId) : currentSolution;
    const code = solution?.code || "";
    if ($("#screen-code").textContent !== code) {
      $("#screen-code").textContent = code;
      $("#screen-code-pane").scrollTop = 0;
      $("#screen-code-pane").scrollLeft = 0;
    }
    renderTests(solution);
    scheduleCodeFit();
    $("#screen-latest").setAttribute("aria-pressed", String(!selectedId));
    for (const button of $("#screen-history-list").children)
      button.setAttribute("aria-pressed", String(button.dataset.solutionId === selectedId));
  }

  function renderHistory() {
    const entries = orderedHistory();
    $("#screen-history-list").replaceChildren(...entries.map((solution, index) => {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.solutionId = solution.id;
      button.textContent = `Python ${entries.length - index}`;
      button.title = `${solution.title || "Python solution"} · ${solution.createdAt}`;
      button.onclick = () => { selectedId = solution.id; renderCode(); };
      return button;
    }));
    renderCode();
  }

  function remember(solution) {
    if (!validSolution(solution)) throw new Error("The screen service returned an invalid solution.");
    history.set(solution.id, solution);
    renderHistory();
  }

  function clearWake() {
    clearTimeout(wakeTimer);
    wakeTimer = null;
  }

  function halt() {
    generation++;
    running = false;
    clearWake();
    request?.controller.abort();
    if (request) clearTimeout(request.timeout);
    request = null;
    rawFrame = null;
    candidate = null;
    pendingResult = null;
    decoding = false;
    retryAt = 0;
    failures = 0;
    settledRevision = -1;
    lastInspectedSequence = -1;
    reinspectAt = 0;
    lastSequence = -1;
    unsubscribeFrame?.();
    unsubscribeError?.();
    unsubscribeFrame = unsubscribeError = null;
    $("#screen-stop").disabled = !settings?.enabled;
    return available ? nativeOperation(() => desktop.stopScreenVideo()) : Promise.resolve();
  }

  function fail(message) {
    void halt().catch(error => status(`${message} ${error.message}`, true));
    status(message, true);
  }

  async function start() {
    const stopped = halt();
    const token = generation;
    await stopped;
    if (token !== generation || !settings?.enabled || !sessionId) return;
    currentSolution = null;
    selectedId = null;
    renderCode();
    running = true;
    $("#screen-stop").disabled = false;
    status("Starting capture…");
    unsubscribeFrame = desktop.onScreenVideo(frame => {
      if (token === generation && running) receiveFrame(frame, token);
    });
    unsubscribeError = desktop.onScreenVideoError(message => {
      if (token === generation && running) fail(String(message));
    });
    try {
      await nativeOperation(async () => {
        if (token === generation && running) await desktop.startScreenVideo();
      });
      if (token === generation && running) status("Waiting for a stable problem…");
    } catch (error) {
      if (token === generation) fail(error.message);
    }
  }

  function receiveFrame(frame, token) {
    if (!Number.isSafeInteger(frame?.sequence) || frame.sequence <= lastSequence) return;
    if (frame.mimeType !== "image/jpeg" || typeof frame.data !== "string" ||
        !frame.data.length || frame.data.length > MAX_FRAME_LENGTH ||
        !Number.isFinite(frame.width) || !Number.isFinite(frame.height) || frame.width <= 0 || frame.height <= 0) {
      fail("The desktop returned an invalid screen frame.");
      return;
    }
    lastSequence = frame.sequence;
    rawFrame = frame;
    if (!decoding) void decodeFrames(token);
  }

  async function fingerprint(frame) {
    const bytes = Uint8Array.from(atob(frame.data), character => character.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: frame.mimeType }));
    try {
      // Exclude system/menu bars without storing or showing a capture preview.
      context.drawImage(bitmap, 0, bitmap.height * 0.06, bitmap.width, bitmap.height * 0.9,
        0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT);
      const image = context.getImageData(0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT).data;
      const pixels = new Uint8Array(SAMPLE_WIDTH * SAMPLE_HEIGHT);
      for (let index = 0; index < pixels.length; index++) {
        const offset = index * 4;
        pixels[index] = (image[offset] * 3 + image[offset + 1] * 6 + image[offset + 2]) / 10;
      }
      return { pixels, aspect: Math.round(bitmap.width / bitmap.height * 1000), text: normalizedFrameText(frame.text) };
    } finally {
      bitmap.close();
    }
  }

  async function decodeFrames(token) {
    decoding = true;
    try {
      while (rawFrame && running && token === generation) {
        const frame = rawFrame;
        rawFrame = null;
        let signature;
        try {
          signature = await fingerprint(frame);
        } catch (error) {
          if (token === generation) status(`Cannot read screen frame: ${error.message}`, true);
          continue;
        }
        if (token !== generation || !running) return;
        const now = performance.now();
        if (materiallyDifferent(candidate?.signature, signature)) {
          revision++;
          candidate = { frame, signature, since: now, revision };
          pendingResult = null;
          clearWake();
          status("Waiting for a stable problem…");
        } else {
          candidate.frame = frame;
        }
      }
    } finally {
      if (token === generation) {
        decoding = false;
        publishResult();
        schedule();
      }
    }
  }

  function publishResult() {
    if (!pendingResult || decoding || rawFrame || !running) return;
    const result = pendingResult;
    pendingResult = null;
    if (result.revision !== revision) return;
    if (result.solution) {
      currentSolution = result.solution;
      selectedId = null;
      renderCode();
      status("Watching");
    } else {
      status(result.status === "waiting" ? "Waiting for a readable problem…" : "Watching");
    }
  }

  function schedule() {
    clearWake();
    if (!running || request || decoding || rawFrame || !candidate) return;
    const settled = settledRevision === candidate.revision;
    if (settled && (candidate.signature.text !== null || candidate.frame.sequence <= lastInspectedSequence)) return;
    // Without OCR, periodically inspect fresh frames even when their pixel delta is tiny.
    // Never resend the exact same native frame or build a queue of missed inspections.
    const delay = Math.max(candidate.since + STABLE_MS, retryAt, settled ? reinspectAt : 0) - performance.now();
    if (delay > 0) {
      wakeTimer = setTimeout(schedule, delay);
      return;
    }
    void analyze(candidate, generation);
  }

  async function analyze(target, token) {
    const active = { controller: new AbortController(), revision: target.revision, sequence: target.frame.sequence, timedOut: false };
    request = active;
    active.timeout = setTimeout(() => {
      active.timedOut = true;
      active.controller.abort();
    }, 240000);
    status("Reading problem…");
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/screen/frame`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: active.controller.signal,
        body: JSON.stringify({ image: { data: target.frame.data, mimeType: target.frame.mimeType }, sequence: target.frame.sequence }),
      });
      const result = await response.json();
      if (!response.ok) {
        const error = new Error(typeof result.error === "string" ? result.error : `Screen request failed (${response.status}).`);
        error.fatal = [400, 401, 403, 404, 413, 422, 429, 507].includes(response.status) ||
          /authenticat|log[ -]?in|sign[ -]?in|permission|not configured|subscription|unsupported.*image/i.test(error.message);
        throw error;
      }
      if (token !== generation || !running || active.controller.signal.aborted) return;
      if (!["waiting", "duplicate", "solved"].includes(result.status) ||
          (result.status === "solved" && !result.solution))
        throw new Error("The screen service returned an invalid response.");
      if (result.solution) remember(result.solution);
      settledRevision = active.revision;
      lastInspectedSequence = active.sequence;
      reinspectAt = performance.now() + REINSPECT_MS;
      failures = 0;
      retryAt = 0;
      // History may accept an older result; the current view never does.
      pendingResult = { ...result, revision: active.revision };
      publishResult();
    } catch (error) {
      if (token !== generation || !running) return;
      if (error.fatal) {
        fail(error.message);
        return;
      }
      failures++;
      retryAt = performance.now() + Math.min(30000, 1500 * 2 ** Math.min(failures - 1, 5));
      status(active.timedOut ? "Screen request timed out; retrying…" : `${error.message} Retrying…`, true);
    } finally {
      clearTimeout(active.timeout);
      if (request === active) {
        request = null;
        schedule();
      }
    }
  }

  async function openSetup() {
    const dialog = $("#screen-setup-dialog");
    const errorNode = $("#screen-setup-error");
    errorNode.hidden = true;
    $("#screen-save").disabled = true;
    if (!dialog.open) dialog.showModal();
    try {
      if (!available) throw new Error("Screen coding requires the macOS desktop app.");
      const [saved, displays] = await Promise.all([
        nativeOperation(() => desktop.getScreenSettings()), desktop.listScreenDisplays(),
      ]);
      settings = saved;
      $("#screen-enabled").checked = saved.enabled;
      for (const [selector, selected] of [["#screen-capture-display", saved.captureDisplayId], ["#screen-output-display", saved.outputDisplayId]]) {
        const picker = $(selector);
        picker.replaceChildren(new Option("Choose display", ""), ...displays.map(display =>
          new Option(`${display.label} · ${display.width} × ${display.height}${display.primary ? " · primary" : ""}`, display.id)));
        if (selected && !displays.some(display => display.id === selected)) {
          const missing = new Option("Saved display unavailable", selected);
          missing.disabled = true;
          picker.append(missing);
        }
        picker.value = selected || "";
      }
      if (displays.length < 2) throw new Error("Connect separate capture and code displays.");
      $("#screen-save").disabled = false;
    } catch (error) {
      errorNode.textContent = error.message;
      errorNode.hidden = false;
    }
  }

  $("#screen-view-button").onclick = () => showScreen(true);
  $("#conversation-view-button").onclick = () => showScreen(false);
  $("#screen-latest").onclick = () => { selectedId = null; renderCode(); };
  $("#screen-setup").onclick = () => { void openSetup(); };
  $("#screen-setup-close").onclick = () => $("#screen-setup-dialog").close();
  $("#screen-stop").onclick = async () => {
    const stopped = halt();
    const token = generation;
    status("Stopping…");
    try {
      await stopped;
      settings = await nativeOperation(() => desktop.setScreenSettings({ ...settings, enabled: false }));
      if (token === generation) {
        $("#screen-stop").disabled = true;
        status("Off");
      }
    } catch (error) {
      status(`Cannot finish stopping capture or save the off setting: ${error.message}`, true);
    }
  };
  $("#screen-setup-form").onsubmit = async event => {
    event.preventDefault();
    const errorNode = $("#screen-setup-error");
    errorNode.hidden = true;
    const next = {
      enabled: $("#screen-enabled").checked,
      captureDisplayId: $("#screen-capture-display").value,
      outputDisplayId: $("#screen-output-display").value,
    };
    if (!next.captureDisplayId || !next.outputDisplayId || next.captureDisplayId === next.outputDisplayId) {
      errorNode.textContent = "Choose two different displays.";
      errorNode.hidden = false;
      return;
    }
    $("#screen-save").disabled = true;
    try {
      const stopped = halt();
      const token = generation;
      await stopped;
      settings = await nativeOperation(() => desktop.setScreenSettings(next));
      if (token !== generation) return;
      $("#screen-stop").disabled = !settings.enabled;
      $("#screen-setup-dialog").close();
      if (settings.enabled) await start();
      else status("Off");
    } catch (error) {
      errorNode.textContent = error.message;
      errorNode.hidden = false;
      status(error.message, true);
    } finally {
      $("#screen-save").disabled = false;
    }
  };

  async function initialize() {
    if (!available) {
      status("Desktop app required");
      return;
    }
    const token = generation;
    try {
      const saved = await nativeOperation(() => desktop.getScreenSettings());
      if (token !== generation) return;
      settings = saved;
      $("#screen-stop").disabled = !settings.enabled;
      if (settings.enabled) {
        showScreen(true);
        await start();
      }
    } catch (error) {
      status(error.message, true);
    }
  }

  return {
    updateSession(session) {
      if (!session?.id) return;
      const changedSession = sessionId !== session.id;
      if (changedSession) {
        if (sessionId) void halt().catch(error => status(error.message, true));
        sessionId = session.id;
        history.clear();
        selectedId = null;
        currentSolution = null;
      }
      for (const solution of session.codeSolutions || []) {
        if (validSolution(solution)) history.set(solution.id, solution);
      }
      if (changedSession && !running) currentSolution = orderedHistory()[0] || null;
      renderHistory();
      if (!initialized) {
        initialized = true;
        void initialize();
      } else if (changedSession && settings?.enabled) {
        void start().catch(error => status(error.message, true));
      }
    },
  };
}
