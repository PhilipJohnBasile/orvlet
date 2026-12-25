import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

test("browser-safe services entry bundles without Node built-ins and initializes without process", async () => {
  const result = await build({
    stdin: {
      contents: 'import * as services from "./src/index.ts"; globalThis.serviceNames = Object.keys(services);',
      resolveDir: fileURLToPath(new URL("../", import.meta.url)),
      loader: "ts",
    },
    bundle: true,
    platform: "browser",
    format: "iife",
    write: false,
    logLevel: "silent",
    plugins: [{ name: "refuse-node", setup(b) {
      b.onResolve({ filter: /^node:/ }, (args) => ({ errors: [{ text: `Browser entry imports ${args.path} from ${args.importer}` }] }));
    } }],
  });
  const sandbox: Record<string, unknown> = { TextEncoder, TextDecoder, URL, console, setTimeout, clearTimeout };
  runInNewContext(result.outputFiles[0]!.text, sandbox, { timeout: 5000 });
  const names = sandbox.serviceNames as string[];
  for (const name of ["ISettingService", "IDotService", "IProviderSettingsService", "IModelSelectionService", "ITextGeneratorService"]) {
    assert.ok(names.includes(name), `Missing browser service descriptor: ${name}`);
  }
  for (const name of ["loadDotSettingsFile", "resolveDotSettingsFilePath", "loadManagedPolicySettings", "applyManagedPolicy", "stripManagedKeysFromPatch", "createRestrictedProfileAccess"]) {
    assert.ok(!names.includes(name), `Node helper leaked into the browser entry: ${name}`);
  }
});
