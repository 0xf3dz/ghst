"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { ScreenVideo } = require("./screen-video.cjs");

function createScreenControls({ app, ipcMain, screen, userDataPath, requireTrustedContents, getWindow, send }) {
  const settingsPath = path.join(userDataPath, "screen-settings.json");
  let settings = { enabled: false, captureDisplayId: "", outputDisplayId: "" };
  let generation = 0;
  const video = new ScreenVideo(send, { packaged: app.isPackaged });

  function validate(value) {
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        typeof value.enabled !== "boolean" || typeof value.captureDisplayId !== "string" ||
        typeof value.outputDisplayId !== "string" ||
        !/^(?:[1-9]\d{0,9})?$/.test(value.captureDisplayId) ||
        !/^(?:[1-9]\d{0,9})?$/.test(value.outputDisplayId) ||
        Number(value.captureDisplayId) > 0xffffffff || Number(value.outputDisplayId) > 0xffffffff) {
      throw new TypeError("Screen settings require enabled and valid capture/output display IDs.");
    }
    return { enabled: value.enabled, captureDisplayId: value.captureDisplayId, outputDisplayId: value.outputDisplayId };
  }

  function selectedDisplays(value) {
    if (!value.enabled || !value.captureDisplayId || !value.outputDisplayId) {
      throw new Error("Enable Screen coding and save a capture display and an output display first.");
    }
    if (value.captureDisplayId === value.outputDisplayId) {
      throw new Error("Choose different capture and output displays.");
    }
    const displays = screen.getAllDisplays();
    const capture = displays.find((display) => String(display.id) === value.captureDisplayId);
    const output = displays.find((display) => String(display.id) === value.outputDisplayId);
    if (!capture || !output) {
      throw new Error("A saved screen display is disconnected. Select connected displays in Screen coding settings. No replacement display was selected.");
    }
    return { capture, output };
  }

  function outputBounds(win, display) {
    if (win.isFullScreen()) throw new Error("Exit full screen before moving the application to the output display.");
    const area = display.workArea;
    const [minimumWidth, minimumHeight] = win.getMinimumSize();
    if (area.width < minimumWidth || area.height < minimumHeight) {
      throw new Error("The output display is too small for the application window.");
    }
    const bounds = win.getBounds();
    const width = Math.min(bounds.width, area.width);
    const height = Math.min(bounds.height, area.height);
    return { x: area.x + Math.floor((area.width - width) / 2), y: area.y + Math.floor((area.height - height) / 2), width, height };
  }

  function moveWindow(win, output) {
    const bounds = outputBounds(win, output);
    if (win.isMaximized()) win.unmaximize();
    win.setBounds(bounds, false);
  }

  function load() {
    try {
      settings = validate(JSON.parse(fs.readFileSync(settingsPath, "utf8")));
    } catch (error) {
      if (error.code !== "ENOENT") throw new Error(`Could not read screen preferences: ${error.message}`);
    }
  }

  function save(value) {
    const temporaryPath = `${settingsPath}.tmp`;
    fs.mkdirSync(userDataPath, { recursive: true });
    try {
      fs.writeFileSync(temporaryPath, `${JSON.stringify(value)}\n`, { mode: 0o600 });
      fs.renameSync(temporaryPath, settingsPath);
    } catch (error) {
      try { fs.unlinkSync(temporaryPath); } catch { /* Preserve the original save failure. */ }
      throw new Error(`Could not save screen preferences: ${error.message}`);
    }
  }

  async function stop() {
    generation += 1;
    await video.stop();
  }

  function install() {
    ipcMain.handle("desktop:get-screen-settings", (event) => {
      requireTrustedContents(event);
      return { ...settings };
    });
    ipcMain.handle("desktop:list-screen-displays", (event) => {
      requireTrustedContents(event);
      const primaryId = screen.getPrimaryDisplay().id;
      return screen.getAllDisplays().map((display) => ({
        id: String(display.id), label: display.label || `Display ${display.id}`,
        width: display.size.width, height: display.size.height, primary: display.id === primaryId,
      }));
    });
    ipcMain.handle("desktop:set-screen-settings", async (event, value) => {
      const win = requireTrustedContents(event);
      const next = validate(value);
      const output = next.enabled ? selectedDisplays(next).output : null;
      if (output) outputBounds(win, output);
      save(next);
      settings = next;
      const operation = ++generation;
      await video.stop();
      requireTrustedContents(event);
      if (operation !== generation) throw new Error("Screen settings changed during this request.");
      if (output) moveWindow(win, selectedDisplays(settings).output);
      return { ...settings };
    });
    ipcMain.handle("desktop:start-screen-video", async (event) => {
      requireTrustedContents(event);
      selectedDisplays(settings);
      const operation = ++generation;
      await video.stop();
      const win = requireTrustedContents(event);
      if (operation !== generation) throw new Error("Screen video start was cancelled.");
      const { output } = selectedDisplays(settings);
      moveWindow(win, output);
      try {
        const result = await video.start(settings.captureDisplayId);
        requireTrustedContents(event);
        if (operation !== generation) throw new Error("Screen video start was cancelled.");
        return result;
      } catch (error) {
        if (operation === generation) await video.stop();
        throw error;
      }
    });
    ipcMain.handle("desktop:stop-screen-video", (event) => {
      requireTrustedContents(event);
      return stop();
    });
    ipcMain.on("desktop:screen-video-ack", (event, sequence) => {
      try { requireTrustedContents(event); } catch { return; }
      video.acknowledge(sequence);
    });
    screen.on("display-removed", (_event, display) => {
      if (!settings.enabled || ![settings.captureDisplayId, settings.outputDisplayId].includes(String(display.id))) return;
      void stop();
      send("desktop:screen-video-error", "A saved screen display disconnected. Capture stopped; no replacement display was selected.");
    });
    screen.on("display-metrics-changed", (_event, display, metrics) => {
      if (!video.current || String(display.id) !== settings.outputDisplayId ||
          !metrics.some((metric) => metric === "bounds" || metric === "workArea")) return;
      const win = getWindow();
      if (!win || win.isDestroyed()) return;
      try { moveWindow(win, selectedDisplays(settings).output); }
      catch (error) {
        void stop();
        send("desktop:screen-video-error", error.message);
      }
    });
  }

  return { load, install, stop };
}

module.exports = { createScreenControls };
