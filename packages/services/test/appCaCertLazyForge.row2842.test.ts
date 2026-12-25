// Run with: pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/appCaCertLazyForge.row2842.test.ts
// Row 2842 (specs/resident-memory.md): node-forge loads only when the CA is first created; a later start reuses the files.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("ensureAppCaCert creates the CA once and reuses it", async () => {
  const home = mkdtempSync(join(tmpdir(), "orvlet-ca-"));
  const { setDataBaseDir } = await import("../src/paths.ts");
  setDataBaseDir(home);
  try {
    const { ensureAppCaCert } = await import("../src/runtime-tools/appCaCert.ts");
    const certPath = ensureAppCaCert();
    const first = readFileSync(certPath, "utf8");
    assert.match(first, /BEGIN CERTIFICATE/u);
    assert.equal(statSync(certPath.replace(/\.pem$/u, ".key")).mode & 0o777, 0o600);
    assert.equal(ensureAppCaCert(), certPath);
    assert.equal(readFileSync(certPath, "utf8"), first, "the existing certificate is kept");
  } finally {
    setDataBaseDir(null);
    rmSync(home, { recursive: true, force: true });
  }
});
