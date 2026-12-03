"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

function buildScreenVideo({ packaged = false } = {}) {
  if (process.platform !== "darwin") return null;
  const architecture = { arm64: "arm64", x64: "x86_64" }[process.arch];
  if (!architecture) throw new Error("Screen video requires an arm64 or x64 Mac.");
  const source = path.join(__dirname, "screen-video.swift");
  const directory = path.join(__dirname, "native");
  const binary = path.join(directory, `screen-video-${process.arch}`);
  if (fs.existsSync(binary) && (packaged || fs.statSync(binary).mtimeMs >= fs.statSync(source).mtimeMs)) return binary;
  if (packaged) throw new Error("The native screen video helper is missing. Rebuild the application.");
  fs.mkdirSync(directory, { recursive: true });
  const temporary = `${binary}.${process.pid}.tmp`;
  try {
    const result = spawnSync("/usr/bin/xcrun", [
      "--sdk", "macosx", "swiftc", "-O", "-swift-version", "5",
      "-target", `${architecture}-apple-macos13.0`,
      "-framework", "AppKit", "-framework", "CoreGraphics",
      "-framework", "CoreMedia", "-framework", "CoreVideo",
      "-framework", "CoreImage", "-framework", "ImageIO",
      "-framework", "Vision",
      "-framework", "ScreenCaptureKit", source, "-o", temporary,
    ], { encoding: "utf8", shell: false, timeout: 120000, maxBuffer: 1024 * 1024 });
    if (result.error || result.status !== 0) {
      throw new Error("Could not build the screen video helper. Install current Xcode Command Line Tools " +
        "(xcode-select --install), then relaunch. " +
        (result.error?.message || result.stderr?.trim() || `swiftc exited ${result.status}`));
    }
    fs.chmodSync(temporary, 0o755);
    fs.renameSync(temporary, binary);
    return binary;
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

module.exports = { buildScreenVideo };
if (require.main === module) {
  try {
    console.log(buildScreenVideo() || "Native screen video is supported only on macOS.");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
