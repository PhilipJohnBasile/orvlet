// Run with: pnpm exec tsx --test packages/server/test/wslBackendOutsideWindowsRow816.test.ts
// Ledger row 816: a saved WSL workspace (from the retired Windows build) that the user tries to
// reconnect on macOS fails at once with a plain English reason and starts no process.
import assert from "node:assert/strict";
import test from "node:test";
import { WSLBackend } from "../src/remote/wsl-backend.js";
import { listWSLDistros } from "../src/remote/wsl-detect.js";

test("row 816: outside Windows a WSL identity lookup is refused before anything runs", { skip: process.platform === "win32" }, async () => {
  const backend = new WSLBackend({ kind: "wsl", distro: "Ubuntu", user: "me" } as ConstructorParameters<typeof WSLBackend>[0]);
  try {
    await assert.rejects(
      backend.resolveIdentity(),
      /^Error: WSL workspaces can only be opened on Windows\. This computer cannot connect to them\.$/u,
    );
  } finally {
    backend.dispose();
  }
});

test("row 816: outside Windows no WSL distribution is listed and wsl.exe is never run", { skip: process.platform === "win32" }, async () => {
  let ran = false;
  const distros = await listWSLDistros(async () => {
    ran = true;
    return Buffer.alloc(0);
  });
  assert.deepEqual(distros, []);
  assert.equal(ran, false);
});
