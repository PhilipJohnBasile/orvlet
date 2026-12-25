// Run with: pnpm exec tsx --test tests/provider-provisioning-remote-only.row1411.test.ts
// specs/provider-credentials.md: provider provisioning adds and updates the providers it copies and
// never deletes a provider that exists only on the remote host (with its rules and default); the
// remote Host picks up its provider file when it changes. Real provider runtime, real files.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  NodePersonalProviderConfigRepository,
  decodeProviderConfigFile,
  encodeProviderConfigFile,
} from "../packages/provider-node/src/index.ts";
import { createProviderConfigRuntime } from "../packages/services/src/model-provider/providerConfigRuntime.ts";
import { ProviderRuntime } from "../packages/services/src/model-provider/providerRuntime.ts";
import { createProviderProvisioningSource } from "../packages/services/src/model-provider/providerProvisioningSource.ts";
import {
  createProviderProvisioningTarget,
  isServableValidation,
  mergeWithRemoteOnlyProviders,
} from "../packages/services/src/model-provider/providerProvisioningTarget.ts";

const builtinPath = fileURLToPath(new URL("../config/provider/orvlet-builtin.json", import.meta.url));

const provider = (providerId: string, baseUrl: string, modelIds: string[] = []) => ({
  providerId,
  templateId: "local-openai-compatible",
  providerName: providerId,
  enabled: true,
  config: {
    group: "standard-personal",
    api: { type: "openai-chat-completions", baseUrl },
    ...(modelIds.length ? { personalModelIds: modelIds } : {}),
  },
});
const file = (config: Record<string, unknown>) => ({ schemaVersion: 1, config: { modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] }, ...config } });
const runner = { providerId: "runner", modelId: "runner-model" };
const gateway = { providerId: "gateway", modelId: "big" };

function remoteFile() {
  return file({
    providerOrder: ["runner", "gateway"],
    providerConfigRules: { providerRules: [provider("runner", "http://127.0.0.1:9999/v1", ["runner-model"]), provider("gateway", "https://old.gateway.example/v1", ["big"])] },
    modelConfigRules: {
      providerModelRules: [
        { ...runner, config: { properties: { promptProfile: "full" } } },
        { ...gateway, config: { properties: { promptProfile: "compact" } } },
      ],
      manualProviderModelRules: [],
    },
    defaultModelSelection: runner,
    modelRoleDefaults: { title: runner },
  });
}

function incomingFile(withDefault: boolean) {
  return file({
    providerOrder: ["gateway"],
    providerConfigRules: { providerRules: [provider("gateway", "https://new.gateway.example/v1", ["big"])] },
    modelConfigRules: { providerModelRules: [{ ...gateway, config: { properties: { promptProfile: "full" } } }], manualProviderModelRules: [] },
    ...(withDefault ? { defaultModelSelection: gateway, modelRoleDefaults: { compaction: gateway } } : {}),
  });
}

test("the copy updates the providers it carries and keeps the remote-only provider, its rules and its default", () => {
  const merged = encodeProviderConfigFile(
    mergeWithRemoteOnlyProviders(decodeProviderConfigFile(remoteFile()), decodeProviderConfigFile(incomingFile(false))),
  ).config as Record<string, any>;
  assert.deepEqual(merged.providerConfigRules.providerRules.map((rule: any) => rule.providerId), ["gateway", "runner"]);
  assert.equal(merged.providerConfigRules.providerRules[0].config.api.baseUrl, "https://new.gateway.example/v1", "the copied provider is updated");
  assert.deepEqual(merged.providerOrder, ["gateway", "runner"]);
  assert.deepEqual(
    merged.modelConfigRules.providerModelRules.map((rule: any) => [rule.providerId, rule.config.properties.promptProfile]),
    [["gateway", "full"], ["runner", "full"]],
    "the copied provider's rules replace the remote's; the remote-only provider keeps its own",
  );
  assert.deepEqual(merged.defaultModelSelection, runner, "without a default in the copy, the remote keeps its own");
  assert.deepEqual(merged.modelRoleDefaults, { title: runner });
});

test("the copy's default and role defaults win over the remote's", () => {
  const merged = encodeProviderConfigFile(
    mergeWithRemoteOnlyProviders(decodeProviderConfigFile(remoteFile()), decodeProviderConfigFile(incomingFile(true))),
  ).config as Record<string, any>;
  assert.deepEqual(merged.defaultModelSelection, gateway);
  assert.deepEqual(merged.modelRoleDefaults, { title: runner, compaction: gateway });
});

test("a default whose model exists is servable even without a reasoning level", () => {
  assert.equal(isServableValidation({ ok: true }), true);
  assert.equal(isServableValidation({ ok: false, code: "reasoning-level-missing" }), true);
  assert.equal(isServableValidation({ ok: false, code: "reasoning-level-not-supported" }), true);
  assert.equal(isServableValidation({ ok: false, code: "model-not-found" }), false);
  assert.equal(isServableValidation({ ok: false, code: "provider-not-found" }), false);
});

test("without remote-only providers the copy is stored as it is", () => {
  const remote = decodeProviderConfigFile(file({ providerConfigRules: { providerRules: [provider("gateway", "https://old.gateway.example/v1")] }, defaultModelSelection: gateway }));
  const incoming = decodeProviderConfigFile(incomingFile(false));
  assert.equal(mergeWithRemoteOnlyProviders(remote, incoming), incoming);
});

test("a desktop sync onto a remote with its own loopback provider keeps it and leaves the remote agent a model; the running Host sees later edits", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-provisioning-remote-only-"));
  // As the remote Host wires it (packages/services/src/node.ts): the target writes through the
  // runtime's own personal repository, which polls the file.
  const configRuntime = createProviderConfigRuntime({
    orvletBuiltinFilePath: builtinPath,
    personalFilePath: join(dir, "remote.json"),
    personalPollingIntervalMs: 50,
    watch: false,
  });
  const runtime = new ProviderRuntime({ configRuntime });
  try {
    const remotePath = join(dir, "remote.json");
    // The remote host's own model server, on its own 127.0.0.1, is its default.
    await writeFile(remotePath, JSON.stringify(file({
      providerConfigRules: { providerRules: [provider("runner", "http://127.0.0.1:9999/v1", ["runner-model"])] },
      defaultModelSelection: runner,
    })));
    // The desktop: a loopback model server as default (left out of the copy) plus a hosted gateway.
    const desktopPath = join(dir, "desktop.json");
    await writeFile(desktopPath, JSON.stringify(file({
      providerConfigRules: { providerRules: [provider("local", "http://127.0.0.1:8080/v1", ["qwen"]), provider("gateway", "https://gateway.example/v1", ["big"])] },
      defaultModelSelection: { providerId: "local", modelId: "qwen" },
    })));
    const source = createProviderProvisioningSource({
      personalRepository: new NodePersonalProviderConfigRepository({ filePath: desktopPath, pollingIntervalMs: false }),
      personalConfigFilePath: desktopPath,
    });
    await runtime.start();
    const target = createProviderProvisioningTarget({
      providerRuntime: runtime,
      personalRepository: configRuntime.personalRepository,
      personalConfigFilePath: remotePath,
      stateFilePath: join(dir, "state.json"),
    });
    const result = await target.apply(await source.read("sync-remote-only"));
    assert.equal(result.status, "applied", JSON.stringify(result));
    const stored = JSON.parse(await readFile(remotePath, "utf8")).config;
    assert.deepEqual(stored.providerConfigRules.providerRules.map((rule: any) => rule.providerId).sort(), ["gateway", "runner"]);
    assert.deepEqual(stored.defaultModelSelection, runner, "the remote agent keeps a model it can reach");
    assert.equal(isServableValidation(runtime.registryService.validateSelection(runner)), true);

    // A user edits the remote host's provider file afterwards: the running Host picks it up.
    const edited = JSON.parse(await readFile(remotePath, "utf8"));
    edited.config.providerConfigRules.providerRules.push(provider("second", "http://127.0.0.1:9998/v1", ["second-model"]));
    await writeFile(remotePath, JSON.stringify(edited));
    const second = { providerId: "second", modelId: "second-model" };
    const deadline = Date.now() + 5_000;
    while (!isServableValidation(runtime.registryService.validateSelection(second)) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.equal(isServableValidation(runtime.registryService.validateSelection(second)), true, "the edited provider file reached the registry");
  } finally {
    runtime.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
