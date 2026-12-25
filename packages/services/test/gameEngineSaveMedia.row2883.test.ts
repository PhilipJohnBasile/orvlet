// Run with: pnpm exec tsx --test packages/services/test/gameEngineSaveMedia.row2883.test.ts
// Row 2883: each target saves to its own media (battery cartridge memory, memory card, disc, file), padded to that
// media's capacity, and a save written by one engine process is read back by a fresh one (a power-off and reload).
// The cartridge battery case is also proven in the real emulator (gameEngineConsole.m7.test.ts).
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGameEngine } from "../src/game-engine/gameEngineHost.js";

const CASES = [
  { target: "console-style", profile: "gameboy-dmg", backend: "cartridge-sram", capacity: 8 * 1024 },
  { target: "console-style", profile: "nes", backend: "cartridge-sram", capacity: 8 * 1024 },
  { target: "console-style", profile: "none", backend: "memory-card", capacity: 128 * 1024 },
  { target: "console-style", profile: "c64", backend: "disc", capacity: 170 * 1024 },
  { target: "web", profile: "none", backend: "file", capacity: 64 * 1024 },
] as const;

for (const entry of CASES) {
  test(`${entry.target}/${entry.profile} saves through ${entry.backend} and survives a fresh engine`, async () => {
    const ws = await mkdtemp(join(tmpdir(), "orvlet-game-save-"));
    const make = () => createGameEngine(async () => true, { rootDir: () => join(ws, ".data"), env: () => process.env });
    const scope = { taskId: "task-1", workspacePath: ws };
    const first = make();
    try {
      const created = await first.handle({ ...scope, request: { kind: "create", name: "Star Runner", target: entry.target, hardwareProfile: entry.profile } });
      if (created.kind !== "project") throw new Error("unreachable");
      await realpath(join(ws, created.project.folder));
      const payload = Buffer.from("orvlet-save-0123456789");
      const written = await first.handle({ ...scope, request: { kind: "writeSave", projectId: created.project.id, slot: "auto", bytesBase64: payload.toString("base64"), stateDigest: 42 } });
      assert.equal(written.kind, "saved");
      if (written.kind !== "saved") throw new Error("unreachable");
      assert.equal(written.save.backend, entry.backend);
      assert.equal(Buffer.from(written.save.bytesBase64, "base64").length, entry.capacity, "padded to the media capacity");
      await first.stopAll();
      // Power off: a fresh engine process reads the same save back from disk.
      const second = make();
      try {
        const read = await second.handle({ ...scope, request: { kind: "readSave", projectId: created.project.id, slot: "auto" } });
        if (read.kind !== "save" || !read.save) throw new Error("unreachable");
        assert.equal(read.save.backend, entry.backend);
        assert.equal(read.save.stateDigest, 42);
        assert.deepEqual(Buffer.from(read.save.bytesBase64, "base64").subarray(0, payload.length), payload);
      } finally {
        await second.stopAll();
      }
    } finally {
      await first.stopAll().catch(() => undefined);
      await rm(ws, { recursive: true, force: true });
    }
  });
}
