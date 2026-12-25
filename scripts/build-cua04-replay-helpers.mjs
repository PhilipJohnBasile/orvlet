// Builds the two CUA04 replay helpers (specs/computer-use.md, "App state"; row 778).
//
// Both are the Computer Use helper with one change: listing the windows for a screenshot waits
// for a ScreenCaptureKit completion that never arrives (a held capture), without asking the system
// for any capture. They are used only by scripts/verify-computer-use-cua04-real-app.mjs in
// stalled-capture mode and are never shipped.
//   - `current`: this checkout's sources compiled with -D ORVLET_REPLAY_STALLED_SCREEN_CAPTURE.
//   - `before`: the sources at a git ref (default origin/main, the helper before row 778's round-3
//     capture deadline) with the same stall put in place of its single SCShareableContent call.
//
// Run: node scripts/build-cua04-replay-helpers.mjs <output-directory> [git-ref]
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const nativeDir = "packages/desktop/native/computer-use";
const sourceNames = ["Protocol.swift", "TextRecognition.swift", "main.swift"];
const outputDir = process.argv[2] ? resolve(process.argv[2]) : null;
const ref = process.argv[3] ?? "origin/main";
if (!outputDir) throw new Error("Usage: node scripts/build-cua04-replay-helpers.mjs <output-directory> [git-ref]");
const arch = process.arch === "arm64" ? "arm64" : "x86_64";
const swiftc = (...args) => execFileSync("/usr/bin/swiftc", ["-O", "-target", `${arch}-apple-macos14.0`, ...args], { stdio: "inherit" });

await mkdir(outputDir, { recursive: true });

// current: the checked-out sources with the replay flag.
const currentPath = join(outputDir, "helper-current-stalled-capture");
// The current helper also has ElementActions.swift (added after the CUA04 replay refs).
const currentSourceNames = ["Protocol.swift", "TextRecognition.swift", "ElementActions.swift", "main.swift"];
swiftc("-D", "ORVLET_REPLAY_STALLED_SCREEN_CAPTURE", ...currentSourceNames.map((name) => join(root, nativeDir, name)), "-o", currentPath);

// before: the sources at `ref`, the one listing call replaced by the same stall.
const LISTING = "try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)";
const STALL = `
/// CUA04 replay only: a held ScreenCaptureKit listing (never resumed, ignores cancellation).
func replayStalledShareableContent() async throws -> SCShareableContent {
    await withUnsafeContinuation { (_: UnsafeContinuation<Void, Never>) in }
    throw HelperError(code: "internal", message: "The replay stall ended.")
}
`;
const scratch = await mkdtemp(join(tmpdir(), "cua04-before-"));
try {
  const commit = execFileSync("git", ["-C", root, "rev-parse", ref], { encoding: "utf8" }).trim();
  for (const name of sourceNames) {
    let text = execFileSync("git", ["-C", root, "show", `${commit}:${nativeDir}/${name}`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (name === "main.swift") {
      const count = text.split(LISTING).length - 1;
      if (count !== 1) throw new Error(`Expected one SCShareableContent listing in ${ref}:main.swift, found ${count}`);
      text = text.replace(LISTING, "try await replayStalledShareableContent()") + STALL;
    }
    await writeFile(join(scratch, name), text);
  }
  const beforePath = join(outputDir, "helper-before-stalled-capture");
  swiftc(...sourceNames.map((name) => join(scratch, name)), "-o", beforePath);
  console.log(JSON.stringify({ current: currentPath, before: beforePath, beforeRef: ref, beforeCommit: commit }));
} finally {
  await rm(scratch, { recursive: true, force: true });
}
