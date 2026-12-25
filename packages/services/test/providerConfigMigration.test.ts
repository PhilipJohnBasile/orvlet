import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createProviderConfigRuntime } from "../src/model-provider/providerConfigRuntime.js";
import { getAppConfigDir, setDataBaseDir } from "../src/paths.js";

// A ZCode-era `v2/config.json` provider section. Nothing imports it any more (specs/orvlet-identity.md);
// it must stay byte-identical on disk.
const zcodeEraConfig = JSON.stringify({
  provider: {
    "custom-example": {
      name: "Example provider",
      options: { baseURL: "https://provider.example/v1", apiKey: "test-only-key" },
      models: { "model-a": { limit: { context: 32000 } } },
    },
  },
});

test("startup ignores the ZCode-era v2/config.json provider section and leaves it untouched", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-provider-config-"));
  setDataBaseDir(dir);
  const configDir = getAppConfigDir();
  await mkdir(configDir, { recursive: true });
  const legacyPath = join(configDir, "config.json");
  const personalPath = join(configDir, "provider_config.json");
  await writeFile(legacyPath, zcodeEraConfig);
  const recoveries: unknown[] = [];
  const runtime = createProviderConfigRuntime({
    orvletBuiltinFilePath: fileURLToPath(
      new URL("../../../config/provider/orvlet-builtin.json", import.meta.url),
    ),
    personalFilePath: personalPath,
    personalPollingIntervalMs: false,
    watch: false,
    onPersonalConfigRecovery: (event) => recoveries.push(event.error),
  });
  try {
    await runtime.start();
    const config = await runtime.configService.read();
    assert.deepEqual(recoveries, []);
    assert.deepEqual(config.personalProviders.toJSON(), []);
    assert.equal(await readFile(legacyPath, "utf8"), zcodeEraConfig);
  } finally {
    runtime.dispose();
    setDataBaseDir(null);
    await rm(dir, { recursive: true, force: true });
  }
});
