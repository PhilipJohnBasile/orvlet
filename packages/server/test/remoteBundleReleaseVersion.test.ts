// Run with: pnpm exec tsx --test packages/server/test/remoteBundleReleaseVersion.test.ts
// The desktop compares the remote server's reported version with its own release identity and
// re-uploads the server on mismatch. Both server builds must embed `orvletReleaseVersion` (when the
// root manifest declares one), not the bare three-part package version, or every reconnect redeploys.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveServerBundleVersion } from "../remoteBuildVersion.ts";

const rootManifest = JSON.parse(await readFile(new URL("../../../package.json", import.meta.url), "utf8"));

test("the remote bundle version is the release identity from the root manifest", () => {
  const expected = rootManifest.orvletReleaseVersion ?? rootManifest.version;
  assert.equal(resolveServerBundleVersion(), expected);
});

test("a four-part calendar release wins over the three-part package version", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-server-version-"));
  try {
    const manifest = join(dir, "package.json");
    await writeFile(manifest, JSON.stringify({ version: "2026.10.17", orvletReleaseVersion: "2026.10.17.1" }));
    assert.equal(resolveServerBundleVersion(manifest), "2026.10.17.1");
    await writeFile(manifest, JSON.stringify({ version: "1.2.3" }));
    assert.equal(resolveServerBundleVersion(manifest), "1.2.3");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the HTTP server build defines the same release identity", async () => {
  const { SERVER_HTTP_DEFINES } = await import("../tsup.config.ts");
  assert.equal(SERVER_HTTP_DEFINES.__ORVLET_VERSION__, JSON.stringify(resolveServerBundleVersion()));
});
