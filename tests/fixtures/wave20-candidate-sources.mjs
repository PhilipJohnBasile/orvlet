// Declares an uncommitted shared working-tree candidate for the wave20 source-Electron fixtures.
//   node --import tsx tests/fixtures/wave20-candidate-sources.mjs capture <snapshot.json>   (before any build step)
//   node --import tsx tests/fixtures/wave20-candidate-sources.mjs confirm <snapshot.json>   (after the desktop build)
// Then run a fixture with ORVLET_WAVE20_CANDIDATE_SOURCES=<snapshot.json>. Without that variable
// the fixtures require the build commit itself. This script only reads the checkout and the build
// metadata; it never builds, commits, stashes or changes source.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  captureWave20CandidateSources,
  confirmWave20CandidateSources,
  WAVE20_SOURCE_GUARD_PATHS,
  WAVE20_TERMINAL_SOURCE_PATHS,
} from "./wave20-editor-library-helpers.mjs";
import { REMOTE_CLIPS_SOURCE_PATHS } from "./wave20-remote-clips-helpers.mjs";

const [command, target] = process.argv.slice(2);
assert.ok(["capture", "confirm"].includes(command) && target, "usage: capture|confirm <snapshot.json>");
const root = fileURLToPath(new URL("../../", import.meta.url));
const sourceRoot = resolve(process.env.ORVLET_WAVE20_SOURCE_ROOT ?? root);
const desktopPath = resolve(process.env.ORVLET_WAVE20_DESKTOP_DIR ?? join(sourceRoot, "packages/desktop"));
const snapshotPath = resolve(target);
const paths = [...WAVE20_SOURCE_GUARD_PATHS, ...WAVE20_TERMINAL_SOURCE_PATHS, ...REMOTE_CLIPS_SOURCE_PATHS];

const snapshot =
  command === "capture"
    ? await captureWave20CandidateSources({ sourceRoot, paths })
    : await confirmWave20CandidateSources({
        sourceRoot,
        desktopPath,
        snapshot: JSON.parse(await readFile(snapshotPath, "utf8")),
      });
await writeFile(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`, { flag: command === "capture" ? "wx" : "w" });
console.log(
  JSON.stringify({
    command,
    snapshotPath,
    baseCommit: snapshot.baseCommit,
    guardedPaths: Object.keys(snapshot.sourceHashes).length,
    uncommittedPaths: snapshot.uncommittedPaths,
    capturedAt: snapshot.capturedAt,
    confirmedAt: snapshot.confirmedAt ?? null,
    buildTime: snapshot.buildTime ?? null,
  }),
);
