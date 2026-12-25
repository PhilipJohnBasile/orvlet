import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  ORVLET_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE_ENV,
  ORVLET_BUILTIN_PROVIDER_CONFIG_FILE_ENV,
  ORVLET_PERSONAL_PROVIDER_CONFIG_FILE_ENV,
  resolveOrvletBuiltinCachePaths,
} from "@orvlet/provider-node";
import { prepareCliProviderRuntimeEnv } from "../src/provider-runtime-env.ts";

test("exec and review prepare the same local provider paths as prompt mode without inherited configuration", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "orvlet-exec-startup-"));
  try {
    const dataBaseDir = join(fixture, "home");
    const entrypoint = join(fixture, "dist", "orvlet.cjs");
    const bundled = join(fixture, "dist", "provider", "orvlet-builtin.json");
    const catalog = JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      config: {
        providerConfigRules: { templateRules: [], providerRules: [] },
        modelConfigRules: {
          modelRules: [],
          modelApiRules: [],
          providerSiteRules: [],
          templateModelRules: [],
          builtinProviderModelRules: [],
        },
      },
    });
    await mkdir(join(fixture, "dist", "provider"), { recursive: true });
    await writeFile(entrypoint, "// Local entrypoint fixture.\n");
    await writeFile(bundled, catalog);
    const options = {
      dataBaseDir,
      entrypoint,
      env: {},
      appVersion: "0.1.0",
      platform: "darwin-arm64",
    };
    const execPaths = await prepareCliProviderRuntimeEnv({ ...options, argv: ["exec", "/title"] });
    const promptPaths = await prepareCliProviderRuntimeEnv({ ...options, argv: ["-p", "/title"] });
    const reviewPaths = await prepareCliProviderRuntimeEnv({
      ...options,
      argv: ["review", "--staged"],
    });
    const cache = resolveOrvletBuiltinCachePaths({
      environmentConfigRoot: join(dataBaseDir, ".orvlet", "v2"),
      platform: options.platform,
      appVersion: options.appVersion,
    });
    assert.deepEqual(execPaths, {
      [ORVLET_BUILTIN_PROVIDER_CONFIG_FILE_ENV]: cache.activeFilePath,
      [ORVLET_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE_ENV]: await realpath(bundled),
      [ORVLET_PERSONAL_PROVIDER_CONFIG_FILE_ENV]: join(
        dataBaseDir,
        ".orvlet",
        "v2",
        "provider_config.json",
      ),
    });
    assert.deepEqual(execPaths, promptPaths);
    assert.deepEqual(reviewPaths, promptPaths);
    assert.equal(await readFile(bundled, "utf8"), catalog, "bundled providers are not modified");
    await assert.rejects(access(execPaths[ORVLET_PERSONAL_PROVIDER_CONFIG_FILE_ENV]!), {
      code: "ENOENT",
    });
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("exec and review preserve explicit provider paths without resolving or creating replacements", async () => {
  const explicit = {
    [ORVLET_BUILTIN_PROVIDER_CONFIG_FILE_ENV]: "/fixture/existing-builtin.json",
    [ORVLET_PERSONAL_PROVIDER_CONFIG_FILE_ENV]: "/fixture/existing-personal.json",
  };
  for (const argv of [
    ["exec", "/title"],
    ["review", "--staged"],
  ]) {
    const result = await prepareCliProviderRuntimeEnv({
      argv,
      env: explicit,
      entrypoint: "/fixture/missing-entrypoint",
    });
    assert.deepEqual(result, explicit);
  }
});

test("help, version and unrelated utility commands do not prepare providers", async () => {
  for (const argv of [
    ["exec", "--help"],
    ["exec", "--version"],
    ["review", "--help"],
    ["review", "--version"],
    ["sandbox", "--", "/bin/true"],
    ["completion", "bash"],
    ["execpolicy", "check", "--", "pwd"],
  ]) {
    assert.deepEqual(
      await prepareCliProviderRuntimeEnv({
        argv,
        env: {},
        entrypoint: "/fixture/missing-entrypoint",
      }),
      {},
      argv.join(" "),
    );
  }
});

test("--base-url writes a one-run endpoint provider file and refuses incomplete or non-http input", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "orvlet-base-url-"));
  try {
    const entrypoint = join(fixture, "dist", "orvlet.cjs");
    await mkdir(join(fixture, "dist", "provider"), { recursive: true });
    await writeFile(entrypoint, "// Local entrypoint fixture.\n");
    await writeFile(
      join(fixture, "dist", "provider", "orvlet-builtin.json"),
      JSON.stringify({
        schemaVersion: 1,
        revision: 1,
        config: {
          providerConfigRules: { templateRules: [], providerRules: [] },
          modelConfigRules: { modelRules: [], modelApiRules: [], providerSiteRules: [], templateModelRules: [], builtinProviderModelRules: [] },
        },
      }),
    );
    const base = { dataBaseDir: join(fixture, "home"), entrypoint, env: {}, appVersion: "0.1.0", platform: "darwin-arm64" };
    const paths = await prepareCliProviderRuntimeEnv({
      ...base,
      argv: ["exec", "--base-url", "http://127.0.0.1:8080/v1/", "--model", "qwen-local", "hello"],
    });
    const file = paths[ORVLET_PERSONAL_PROVIDER_CONFIG_FILE_ENV];
    assert.ok(file && !file.startsWith(fixture), "written to its own temporary folder, not the user's home");
    const written = JSON.parse(await readFile(file, "utf8"));
    assert.equal(written.config.providerConfigRules.providerRules[0].config.api.baseUrl, "http://127.0.0.1:8080/v1");
    assert.deepEqual(written.config.defaultModelSelection, { providerId: "cli-endpoint", modelId: "qwen-local" });
    await assert.rejects(prepareCliProviderRuntimeEnv({ ...base, argv: ["exec", "--base-url", "http://x/v1", "hi"] }), /needs --model/u);
    await assert.rejects(prepareCliProviderRuntimeEnv({ ...base, argv: ["exec", "--base-url", "file:///etc", "--model", "m", "hi"] }), /http/u);
    await rm(join(file, ".."), { recursive: true, force: true });
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
