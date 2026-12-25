// Remote provider provisioning with a local model server as the default: the loopback provider is
// not copied to the remote host, and a default the remote cannot serve is dropped instead of
// failing the whole sync (and with it the remote workspace connection).
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  NodePersonalProviderConfigRepository,
  decodeProviderConfigFile,
} from "../packages/provider-node/src/index.ts";
import {
  createProviderProvisioningSource,
  withoutMachineLocalProviders,
} from "../packages/services/src/model-provider/providerProvisioningSource.ts";
import {
  createProviderProvisioningTarget,
  withoutUnservableDefaults,
} from "../packages/services/src/model-provider/providerProvisioningTarget.ts";
import { readFile } from "node:fs/promises";
import { providerProvisioningPersonalConfigSchema } from "../packages/shared/src/provider-provisioning.ts";

const localDefault = { providerId: "local", modelId: "qwen2.5-coder" };
const cloudModel = { providerId: "gateway", modelId: "big" };

function personalFile() {
  return {
    schemaVersion: 1,
    config: {
      providerOrder: ["local", "gateway"],
      providerConfigRules: {
        providerRules: [
          {
            providerId: "local",
            config: {
              group: "standard-personal",
              api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:8080/v1" },
            },
          },
          {
            providerId: "gateway",
            config: {
              group: "standard-personal",
              api: { type: "openai-chat-completions", baseUrl: "https://gateway.example/v1" },
            },
          },
        ],
      },
      modelConfigRules: {
        providerModelRules: [{ providerId: "local", modelId: "qwen2.5-coder", config: {} }],
        manualProviderModelRules: [],
      },
      defaultModelSelection: localDefault,
      modelRoleDefaults: { title: localDefault, compaction: cloudModel },
    },
  };
}

test("the provisioning source leaves a loopback provider and every reference to it out of the remote copy", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-provisioning-"));
  try {
    const filePath = join(dir, "personal.json");
    await writeFile(filePath, `${JSON.stringify(personalFile(), null, 2)}\n`);
    const personalRepository = new NodePersonalProviderConfigRepository({ filePath, pollingIntervalMs: false });
    const source = createProviderProvisioningSource({ personalRepository, personalConfigFilePath: filePath });
    const envelope = await source.read("sync-1");
    const config = envelope.personalConfig as ReturnType<typeof personalFile>["config"];

    assert.deepEqual(config.providerConfigRules.providerRules.map((rule) => rule.providerId), ["gateway"]);
    assert.deepEqual(config.providerOrder, ["gateway"]);
    assert.deepEqual(config.modelConfigRules.providerModelRules, []);
    assert.equal("defaultModelSelection" in config, false, "the local default is not sent");
    assert.deepEqual(config.modelRoleDefaults, { compaction: cloudModel }, "only the reachable role default is sent");
    // The reduced copy is still a valid personal file for the remote to store.
    assert.equal(providerProvisioningPersonalConfigSchema.safeParse(config).success, true);
    assert.equal(decodeProviderConfigFile({ schemaVersion: 1, config }).providers.keys().length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a configuration without loopback providers is sent unchanged", () => {
  const file = personalFile();
  file.config.providerConfigRules.providerRules = file.config.providerConfigRules.providerRules.filter(
    (rule) => rule.providerId === "gateway",
  );
  const config = { ...file.config, providerOrder: ["gateway"], defaultModelSelection: cloudModel, modelRoleDefaults: { compaction: cloudModel } };
  assert.equal(withoutMachineLocalProviders(config), config);
});

test("the target drops a default the remote cannot serve and keeps servable ones", () => {
  const update = decodeProviderConfigFile(personalFile());
  const servable = (selection: { providerId: string }) => selection.providerId === "gateway";
  const reduced = withoutUnservableDefaults(update, servable);
  assert.equal(reduced.defaultModelSelection, undefined);
  assert.deepEqual(reduced.modelRoleDefaults, { compaction: cloudModel });
  assert.equal(reduced.providers.keys().length, update.providers.keys().length, "providers are never removed");

  const allServable = withoutUnservableDefaults(update, () => true);
  assert.equal(allServable, update, "nothing changes when every default can be served");
});

test("a local-network provider is copied with its per-model rules and the default (row 1378)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-provisioning-"));
  try {
    const filePath = join(dir, "personal.json");
    const lan = { providerId: "fixture", modelId: "fixture-model" };
    await writeFile(filePath, JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: { providerRules: [{
          providerId: "fixture", templateId: "local-openai-compatible", providerName: "Fixture", enabled: true,
          config: { group: "standard-personal", access: { type: "api-key" },
            api: { type: "openai-chat-completions", baseUrl: "http://192.168.1.20:8080/v1" }, personalModelIds: ["fixture-model"] },
        }] },
        modelConfigRules: { providerModelRules: [{ ...lan, config: { properties: { promptProfile: "full" } } }], manualProviderModelRules: [] },
        defaultModelSelection: lan,
      },
    }));
    const personalRepository = new NodePersonalProviderConfigRepository({ filePath, pollingIntervalMs: false });
    const source = createProviderProvisioningSource({ personalRepository, personalConfigFilePath: filePath });
    const config = (await source.read("sync-lan")).personalConfig as Record<string, any>;
    assert.deepEqual(config.defaultModelSelection, lan);
    assert.equal(config.modelConfigRules.providerModelRules.length, 1, JSON.stringify(config.modelConfigRules));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("when only loopback providers exist, the remote's own provider file is left untouched (row 817)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-provisioning-"));
  try {
    const localPath = join(dir, "local.json");
    const local = personalFile();
    local.config.providerConfigRules.providerRules = local.config.providerConfigRules.providerRules.filter((rule) => rule.providerId === "local");
    local.config.providerOrder = ["local"];
    local.config.modelRoleDefaults = { title: localDefault, compaction: localDefault };
    await writeFile(localPath, JSON.stringify(local));
    const source = createProviderProvisioningSource({
      personalRepository: new NodePersonalProviderConfigRepository({ filePath: localPath, pollingIntervalMs: false }),
      personalConfigFilePath: localPath,
    });
    const envelope = await source.read("sync-runner");

    const remotePath = join(dir, "remote.json");
    const remoteText = `${JSON.stringify({ schemaVersion: 1, config: {
      providerConfigRules: { providerRules: [{ providerId: "runner", config: { group: "standard-personal",
        api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:9999/v1" } } }] },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
    } }, null, 2)}\n`;
    await writeFile(remotePath, remoteText);
    let writes = 0;
    const remoteRepository = new NodePersonalProviderConfigRepository({ filePath: remotePath, pollingIntervalMs: false });
    const target = createProviderProvisioningTarget({
      providerRuntime: {
        start: async () => {},
        registryService: { refresh: async () => { throw new Error("no registry refresh expected"); } },
      } as never,
      personalRepository: { ...remoteRepository, read: () => remoteRepository.read(), update: async () => { writes += 1; throw new Error("no write expected"); } } as never,
      personalConfigFilePath: remotePath,
      stateFilePath: join(dir, "state.json"),
    });
    const result = await target.apply(envelope);
    assert.equal(result.status, "applied");
    assert.equal(result.personalProviderCount, 0);
    assert.equal(writes, 0, "the remote file is not rewritten");
    assert.equal(await readFile(remotePath, "utf8"), remoteText, "the runner keeps its own provider");
    assert.equal((await target.apply(envelope)).status, "already-applied");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
