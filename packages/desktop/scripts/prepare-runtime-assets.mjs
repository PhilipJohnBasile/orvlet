#!/usr/bin/env node

import process from "node:process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveNativeSearchReleasePlan } from "../../../scripts/native-search-tools-config.mjs";
import { runCommand } from "../../../scripts/spawn-command.mjs";
import { getTargetPlatform } from "./target-platform.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(scriptDir, "..");
const pnpmCommand = "pnpm";
const target = getTargetPlatform();
const nativeSearchReleasePlan = resolveNativeSearchReleasePlan({
  platform: target.os,
  arch: target.arch,
});
// The Swift helpers degrade to "not built" when the toolchain or framework is missing:
// Apple Foundation Models bridge, Computer Use (specs/computer-use.md), Apple data connectors
// (specs/apple-connectors.md) and voice input (specs/voice-input.md).
// Orvlet Engine: Apple Silicon only, skipped without Swift, CMake or the Metal toolchain
// (see specs/orvlet-engine.md).
const shouldPrepareOrvletEngine = target.arch === "arm64";

// The desktop agent is built as a JS bundle (prepare:agent-bundle) and executed by the app's Electron Node runtime.
// Remote cross-platform native binaries are still provided by prepare:remote-assets.
// Native search uses local archives and the first-party arm64 source.
const localRuntimeScripts = [
  "prepare:agent-bundle",
  ...(nativeSearchReleasePlan.enabled ? ["prepare:native-search"] : []),
  "prepare:foundation-models",
  "prepare:computer-use",
  "prepare:apple-data",
  "prepare:voice",
  // PDF text for knowledge collections (specs/knowledge-collections.md).
  "prepare:pdf-text",
  // Recent task titles in Spotlight, opt-in (specs/shortcuts-and-spotlight.md).
  "prepare:spotlight",
  "prepare:image",
  // Cosine top-k with Accelerate and Metal (specs/native-cosine-topk-row2836.md).
  "prepare:cosine-topk",
  // Zero-VRAM Apple NaturalLanguage embeddings & language detection fallback (specs/natural-language-fallback.md).
  "prepare:natural-language",
  // Encrypted model vaults, opt-in (specs/encrypted-model-vaults.md).
  "prepare:model-vault",
  // Secure Enclave audit-log signing (specs/audit-log-secure-enclave-v153.md).
  "prepare:audit-signing",
  // Secure Enclave SSH keys with Touch ID (specs/ssh-agent-secure-enclave-v153-row-1155.md).
  "prepare:ssh-secure-enclave",
  // Touch ID or Mac password for the app lock (specs/desktop-app-lock-v153-row-1025.md).
  "prepare:device-owner-auth",
  "prepare:app-lock",
  // Kernel audit-token process identity for orphan recovery (specs/process-lifecycle.md, row 3295).
  "prepare:process-audit-token",
  "prepare:mac-desktop-integration",
  // Saved passwords for the browser credential fill (specs/browser-credential-fill-v153-row1376.md).
  "prepare:browser-passwords",
  // Hardware buddy over Bluetooth LE, opt-in (specs/ble-hardware-buddy.md).
  "prepare:ble-buddy",
  // iOS Simulator live view in the device screen pane (specs/ios-simulator-stream.md).
  "prepare:ios-simulator-viewer",
  // ffmpeg media-edit MCP server, a built-in Settings > MCP entry the user enables (specs/media-edit-mcp.md).
  "prepare:media-mcp",
  // Game tools MCP server (emulator debugger and native engine tools), a built-in Settings > MCP entry (specs/game-engine-mode.md).
  "prepare:game-tools-mcp",
  ...(shouldPrepareOrvletEngine ? ["prepare:orvlet-engine"] : []),
];

function runTimedPnpmScript(scriptName) {
  const startMs = Date.now();
  console.log(`[ci][timer] prepare-runtime-assets:${scriptName} start`);
  try {
    runCommand(pnpmCommand, [scriptName], {
      cwd: desktopRoot,
      env: process.env,
    });
  } finally {
    console.log(
      `[ci][timer] prepare-runtime-assets:${scriptName} end duration_ms=${Date.now() - startMs}`,
    );
  }
}

function runTimedNodeScript(label, scriptFileName) {
  const startMs = Date.now();
  console.log(`[ci][timer] prepare-runtime-assets:${label} start`);
  try {
    runCommand(process.execPath, [resolve(scriptDir, scriptFileName)], {
      cwd: desktopRoot,
      env: process.env,
    });
  } finally {
    console.log(
      `[ci][timer] prepare-runtime-assets:${label} end duration_ms=${Date.now() - startMs}`,
    );
  }
}

const shouldSkipRemoteAssets = process.env.ORVLET_SKIP_REMOTE_ASSETS === "1";

if (!shouldSkipRemoteAssets) {
  // The packaged release has no Node.js runtimes; the app downloads the pinned runtime for a remote
  // platform on demand (specs/ssh-remote-workspaces.md, "Node.js runtime on demand").
  process.env.ORVLET_REMOTE_ASSETS_SKIP_NODE_RUNTIMES = "1";
  runTimedPnpmScript("prepare:remote-assets");
} else {
  // Builds that do not need SSH/Docker remote workspaces can skip the remote asset release; a
  // package built this way cannot deploy to a remote host and says so when a connection is attempted.
  console.log("[prepare:runtime-assets] skip prepare:remote-assets (ORVLET_SKIP_REMOTE_ASSETS=1)");
}

for (const scriptName of localRuntimeScripts) {
  runTimedPnpmScript(scriptName);
}

// Consolidated non-TCC macOS helper (`orvlet-mac-kit`: auth, quicklook, haptics, system-qos;
// specs/macos-native-helper-consolidation.md). Preserves existing fallback helpers above.
runTimedNodeScript("prepare:mac-kit", "build-mac-kit.mjs");
