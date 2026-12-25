// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/standalone-builtin-active-copy.row1357.test.ts
// Row 1357 (specs/offline-mode.md, "Private inference on this Mac"): the standalone CLI reads its
// packaged built-in catalog but keeps the active copy, its lock and its watcher under the data
// directory. Nothing is written next to the packaged file, which may sit in a read-only install.
import assert from "node:assert/strict";
import { chmod, copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ORVLET_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE_ENV,
  ORVLET_BUILTIN_PROVIDER_CONFIG_FILE_ENV,
  ORVLET_PERSONAL_PROVIDER_CONFIG_FILE_ENV,
} from "@orvlet/provider-node";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";

const packagedCatalog = fileURLToPath(new URL("../../../../../config/provider/orvlet-builtin.json", import.meta.url));

test("standalone: the active built-in copy lives under the data directory, the packaged directory stays untouched", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-1357-builtin-"));
  const install = join(root, "install", "provider");
  const bundled = join(install, "orvlet-builtin.json");
  const active = join(root, "home", ".orvlet", "v2", "runtime", "provider", "test", "1.0.0", "endpoint-local", "orvlet-builtin.json");
  const personal = join(root, "home", ".orvlet", "v2", "provider_config.json");
  await mkdir(install, { recursive: true });
  await mkdir(join(root, "home", ".orvlet", "v2"), { recursive: true });
  await copyFile(packagedCatalog, bundled);
  await writeFile(personal, JSON.stringify({ schemaVersion: 1, config: {} }));
  // A read-only install, as in an app bundle: any lock or write next to the packaged file would fail.
  await chmod(install, 0o555);
  const runtime = await startProcessProviderRegistryRuntime(
    {
      [ORVLET_BUILTIN_PROVIDER_CONFIG_FILE_ENV]: active,
      [ORVLET_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE_ENV]: bundled,
      [ORVLET_PERSONAL_PROVIDER_CONFIG_FILE_ENV]: personal,
    },
    { standalone: { legacyCliUserConfigFilePath: join(root, "absent-legacy.json") } },
  );
  try {
    assert.ok(runtime.snapshot, "the registry started from the packaged catalog");
    // The lock beside the active copy may still be held by the watcher's first refresh.
    assert.ok((await readdir(join(active, ".."))).includes("orvlet-builtin.json"), "the active copy was materialized under the data directory");
    assert.deepEqual(await readdir(install), ["orvlet-builtin.json"], "nothing was created next to the packaged catalog");
  } finally {
    runtime.dispose();
    await chmod(install, 0o755);
    await rm(root, { recursive: true, force: true });
  }
});
