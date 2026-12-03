"use strict";

const { spawn } = require("node:child_process");
const { buildScreenVideo } = require("./build-screen-video.cjs");
const MAX_JPEG_BYTES = 6 * 1024 * 1024;
const MAX_TEXT_BYTES = 64 * 1024;
const MAX_PACKET_BYTES = MAX_JPEG_BYTES + MAX_TEXT_BYTES + 13;

class ScreenVideo {
  constructor(send, { packaged = false } = {}) {
    this.send = send;
    this.packaged = packaged;
    this.current = null;
    this.sequence = 0;
  }

  start(displayId) {
    if (process.platform !== "darwin") return Promise.reject(new Error("Native screen video requires macOS 13 or later."));
    if (this.current) return Promise.reject(new Error("Screen video is already starting or active."));
    if (!/^[1-9]\d{0,9}$/.test(displayId) || Number(displayId) > 0xffffffff) {
      return Promise.reject(new Error("The saved capture display ID is invalid."));
    }
    const binary = buildScreenVideo({ packaged: this.packaged });
    const child = spawn(binary, [displayId], { stdio: ["pipe", "pipe", "pipe"], shell: false });
    const state = {
      child, displayId, header: Buffer.alloc(4), headerUsed: 0,
      packet: null, packetUsed: 0, ready: false, started: false,
      stopping: false, failed: false, closed: false, inFlight: null,
    };
    this.current = state;
    child.stderr.resume();
    state.closedPromise = new Promise((resolve) => { state.resolveClosed = resolve; });
    return new Promise((resolve, reject) => {
      state.reject = reject;
      const fail = (message) => {
        if (state.stopping || state.failed) return;
        state.failed = true;
        reject(new Error(message));
        this.send("desktop:screen-video-error", message);
        void this.stop();
      };
      state.fail = fail;
      state.timer = setTimeout(() => fail("No display video was received. Check Screen & System Audio Recording permission, then restart the application."), 30000);
      child.stdin.on("error", () => fail("The screen video helper connection closed."));
      child.once("error", () => fail("Could not launch the screen video helper. Rebuild the application and try again."));
      child.once("close", () => {
        state.closed = true;
        clearTimeout(state.timer);
        clearTimeout(state.ackTimer);
        clearTimeout(state.killTimer);
        if (!state.stopping) fail("Screen video ended. Check recording permission and the selected displays.");
        if (this.current === state) this.current = null;
        state.resolveClosed();
      });
      const acceptPacket = (packet) => {
        const type = packet[0];
        const body = packet.subarray(1);
        if (type === 3 && body.length > 0 && body.length <= 4096) {
          fail(body.toString("utf8"));
          return;
        }
        if (type === 1 && !state.ready && body.length === 4 && String(body.readUInt32LE(0)) === displayId) {
          state.ready = true;
          return;
        }
        if (type !== 2 || !state.ready || state.inFlight !== null || body.length < 16 || body.length > MAX_PACKET_BYTES - 1) {
          fail("Invalid screen video packet sequence.");
          return;
        }
        const width = body.readUInt32LE(0);
        const height = body.readUInt32LE(4);
        const textLength = body.readUInt32LE(8);
        const hasText = textLength !== 0xffffffff;
        const textBytes = hasText ? textLength : 0;
        if (textBytes > MAX_TEXT_BYTES || body.length < 12 + textBytes + 4 || body.length - 12 - textBytes > MAX_JPEG_BYTES) {
          fail("Invalid screen video text or image length.");
          return;
        }
        const text = hasText ? body.toString("utf8", 12, 12 + textBytes) : undefined;
        const jpeg = body.subarray(12 + textBytes);
        if (!width || width > 3840 || !height || height > 2160 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[jpeg.length - 2] !== 0xff || jpeg[jpeg.length - 1] !== 0xd9) {
          fail("Invalid screen video image.");
          return;
        }
        if (this.sequence >= Number.MAX_SAFE_INTEGER) {
          fail("Screen video sequence limit reached. Restart the application.");
          return;
        }
        const sequence = ++this.sequence;
        state.inFlight = sequence;
        clearTimeout(state.timer);
        state.ackTimer = setTimeout(() => fail("The application stopped receiving screen video. Restart capture."), 15000);
        if (!state.started) {
          state.started = true;
          resolve({ displayId });
        }
        this.send("desktop:screen-video", {
          data: jpeg.toString("base64"), mimeType: "image/jpeg", width, height, sequence,
          ...(hasText ? { text } : {}),
        });
      };
      child.stdout.on("data", (chunk) => {
        if (state.stopping || state.failed) return;
        let offset = 0;
        while (offset < chunk.length && !state.stopping && !state.failed) {
          if (!state.packet) {
            const count = Math.min(4 - state.headerUsed, chunk.length - offset);
            chunk.copy(state.header, state.headerUsed, offset, offset + count);
            state.headerUsed += count;
            offset += count;
            if (state.headerUsed < 4) continue;
            const length = state.header.readUInt32LE(0);
            if (length < 1 || length > MAX_PACKET_BYTES) {
              fail("Screen video packet exceeds the supported size.");
              return;
            }
            state.packet = Buffer.allocUnsafe(length);
            state.packetUsed = 0;
          }
          const count = Math.min(state.packet.length - state.packetUsed, chunk.length - offset);
          chunk.copy(state.packet, state.packetUsed, offset, offset + count);
          state.packetUsed += count;
          offset += count;
          if (state.packetUsed === state.packet.length) {
            const packet = state.packet;
            state.packet = null;
            state.headerUsed = 0;
            acceptPacket(packet);
          }
        }
      });
    });
  }

  acknowledge(sequence) {
    const state = this.current;
    if (!state || state.stopping || state.failed || !Number.isSafeInteger(sequence) || state.inFlight !== sequence) return;
    clearTimeout(state.ackTimer);
    state.inFlight = null;
    state.child.stdin.write(Buffer.from([1]));
  }

  async stop() {
    const state = this.current;
    if (!state) return;
    if (state.stopping) return state.closedPromise;
    state.stopping = true;
    clearTimeout(state.timer);
    clearTimeout(state.ackTimer);
    if (!state.started) state.reject?.(new Error("Screen video stopped."));
    state.packet = null;
    state.child.stdin.end();
    state.child.kill("SIGTERM");
    if (!state.closed) {
      state.killTimer = setTimeout(() => state.child.kill("SIGKILL"), 1000);
      await state.closedPromise;
    }
    clearTimeout(state.killTimer);
    if (this.current === state) this.current = null;
  }
}

module.exports = { ScreenVideo };
