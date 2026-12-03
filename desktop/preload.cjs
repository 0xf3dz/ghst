"use strict";

const { contextBridge, ipcRenderer } = require("electron");

function setBoolean(channel, value) {
  if (typeof value !== "boolean") {
    return Promise.reject(
      new TypeError("The desktop setting must be a boolean."),
    );
  }
  return ipcRenderer.invoke(channel, value);
}

function setOpacity(value) {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0.5 ||
    value > 1
  )
    return Promise.reject(
      new TypeError("Window opacity must be between 0.5 and 1."),
    );
  return ipcRenderer.invoke("desktop:set-opacity", value);
}
function subscribe(channel, callback) {
  if (typeof callback !== "function") throw new TypeError("Audio callback must be a function.");
  const handler = (_event, value) => callback(value);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

const screenVideoCallbacks = new Set();
ipcRenderer.on("desktop:screen-video", (_event, frame) => {
  try {
    for (const callback of screenVideoCallbacks) {
      try { callback(frame); }
      catch (error) { console.error("Screen video callback failed.", error); }
    }
  } finally {
    ipcRenderer.send("desktop:screen-video-ack", frame.sequence);
  }
});

function onScreenVideo(callback) {
  if (typeof callback !== "function") throw new TypeError("Screen video callback must be a function.");
  screenVideoCallbacks.add(callback);
  return () => screenVideoCallbacks.delete(callback);
}

function onScreenVideoError(callback) {
  if (typeof callback !== "function") throw new TypeError("Screen video error callback must be a function.");
  const handler = (_event, message) => callback(message);
  ipcRenderer.on("desktop:screen-video-error", handler);
  return () => ipcRenderer.removeListener("desktop:screen-video-error", handler);
}
contextBridge.exposeInMainWorld(
  "desktop",
  Object.freeze({
    isDesktop: true,
    platform: process.platform,
    startZoomAudio: () => ipcRenderer.invoke("desktop:start-zoom-audio"),
    stopZoomAudio: () => ipcRenderer.invoke("desktop:stop-zoom-audio"),
    onZoomAudio: (callback) => subscribe("desktop:zoom-audio", callback),
    onZoomAudioError: (callback) => subscribe("desktop:zoom-audio-error", callback),
    getScreenSettings: () => ipcRenderer.invoke("desktop:get-screen-settings"),
    listScreenDisplays: () => ipcRenderer.invoke("desktop:list-screen-displays"),
    setScreenSettings: (value) => ipcRenderer.invoke("desktop:set-screen-settings", value),
    startScreenVideo: () => ipcRenderer.invoke("desktop:start-screen-video"),
    stopScreenVideo: () => ipcRenderer.invoke("desktop:stop-screen-video"),
    onScreenVideo,
    onScreenVideoError,
    setCompact: (enabled) => setBoolean("desktop:set-compact", enabled),
    setAlwaysOnTop: (enabled) =>
      setBoolean("desktop:set-always-on-top", enabled),
    setOpacity,
    getDisguise: () => ipcRenderer.invoke("desktop:get-disguise"),
    setDisguise: (value) => ipcRenderer.invoke("desktop:set-disguise", value),
  }),
);
