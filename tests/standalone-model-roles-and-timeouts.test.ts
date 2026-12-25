import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AiSdkModelAdapter } from "../apps/orvlet-cli/packages/adapters/src/model/runner.ts";
import { workflowActorModelPolicy } from "../apps/orvlet-cli/packages/bootstrap/src/app/workflow-actor-model.ts";
import { resolveSessionModelRoleDefaults } from "../apps/orvlet-cli/packages/bootstrap/src/app/model-role-defaults.ts";
import {
  ApiKeyAccessConfig,
  LOCAL_PROVIDER_RESPONSE_TIMEOUT_MS,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
  projectModelRoleDefaults,
  resolveModelRoleSelection,
  resolveProviderResponseTimeoutMs,
  type ProviderRegistryView,
} from "../packages/provider/src/index.ts";
import {
  NodeModelSelectionConfigRepository,
  NodePersonalProviderConfigRepository,
  decodeProviderConfigFile,
  encodeProviderConfigFile,
} from "../packages/provider-node/src/index.ts";
import { createModelSelectionService } from "../packages/services/src/model-provider/providerFacadeServices.ts";
import { providerProvisioningPersonalConfigSchema } from "../packages/shared/src/provider-provisioning.ts";

function fakeRegistry(
  providers: Array<{ providerId: string; hidden?: boolean; models: Record<string, string[]> }>,
): ProviderRegistryView {
  return {
    revision: 1,
    providers: providers.map((provider) => ({
      providerId: provider.providerId,
      config: { visibility: provider.hidden ? "hidden" : "visible" },
      models: Object.entries(provider.models).map(([modelId, levels]) => ({
        modelId,
        config: { optionSpecs: { reasoningLevel: { values: levels } } },
      })),
    })),
  } as never;
}

const registry = fakeRegistry([
  { providerId: "llama-cpp", models: { "llama-3.2-1b": ["default"] } },
  { providerId: "ollama", models: { "qwen3:27b": ["off", "high"] } },
  { providerId: "hidden", hidden: true, models: { m: ["default"] } },
]);

test("role resolution keeps available models and reports removed ones as missing", () => {
  assert.deepEqual(resolveModelRoleSelection(registry, undefined), { status: "unset" });
  const title = {
    providerId: "llama-cpp",
    modelId: "llama-3.2-1b",
    options: { reasoningLevel: "default" },
  };
  assert.deepEqual(resolveModelRoleSelection(registry, title), {
    status: "available",
    selection: title,
  });
  // A level the model no longer offers is completed with its highest level instead of failing.
  assert.deepEqual(
    resolveModelRoleSelection(registry, {
      providerId: "ollama",
      modelId: "qwen3:27b",
      options: { reasoningLevel: "max" },
    }),
    {
      status: "available",
      selection: {
        providerId: "ollama",
        modelId: "qwen3:27b",
        options: { reasoningLevel: "high" },
      },
    },
  );
  for (const gone of [
    { providerId: "llama-cpp", modelId: "deleted-model" },
    { providerId: "removed-provider", modelId: "x" },
    { providerId: "hidden", modelId: "m", options: { reasoningLevel: "default" } },
  ]) {
    assert.equal(resolveModelRoleSelection(registry, gone).status, "missing");
  }
  const view = projectModelRoleDefaults(registry, {
    title,
    compaction: { providerId: "llama-cpp", modelId: "deleted-model" },
  });
  assert.deepEqual(
    view.roles.map((entry) => [entry.role, entry.status]),
    [
      ["subagent", "unset"],
      ["compaction", "missing"],
      ["title", "available"],
      ["workflowActor", "unset"],
      ["approvalReviewer", "unset"],
      ["sourceControlWriter", "unset"],
    ],
  );
  // The missing role keeps its stored identity so settings can name it.
  assert.equal(view.roles[1]?.selection?.modelId, "deleted-model");
});

test("session role defaults drop missing models and log instead of failing", () => {
  const warnings: unknown[] = [];
  const source = { getView: () => registry } as never;
  const resolved = resolveSessionModelRoleDefaults({
    requested: {
      title: {
        providerId: "llama-cpp",
        modelId: "llama-3.2-1b",
        options: { reasoningLevel: "default" },
      },
      subagent: { providerId: "gone", modelId: "gone" },
    },
    registry: source,
    logger: { info: () => {}, warn: (...args: unknown[]) => warnings.push(args) },
  });
  assert.deepEqual(resolved, {
    title: {
      providerId: "llama-cpp",
      modelId: "llama-3.2-1b",
      options: { reasoningLevel: "default" },
    },
  });
  assert.equal(warnings.length, 1);
  assert.equal(
    resolveSessionModelRoleDefaults({ requested: undefined, registry: source }),
    undefined,
  );
});

test("workflow actors: run choice > resume pin > role default > parent model", () => {
  const parent = { providerId: "ollama", modelId: "qwen3:27b" };
  const role = { providerId: "llama-cpp", modelId: "llama-3.2-1b" };
  const run = { providerId: "ollama", modelId: "other" };
  assert.deepEqual(workflowActorModelPolicy({ parentSelection: parent }).configOverrides, {});
  assert.deepEqual(
    workflowActorModelPolicy({ parentSelection: parent, roleSelection: role }).configOverrides,
    { modelSelection: role },
  );
  assert.deepEqual(
    workflowActorModelPolicy({ parentSelection: parent, roleSelection: role, runSelection: run })
      .configOverrides,
    { modelSelection: run },
  );
  assert.deepEqual(
    workflowActorModelPolicy({ parentSelection: parent, roleSelection: role }, "ollama/qwen3:27b")
      .configOverrides,
    {},
    "a pin equal to the parent model keeps the parent baseline",
  );
  assert.deepEqual(
    workflowActorModelPolicy(
      { parentSelection: parent, roleSelection: role },
      "llama-cpp/llama-3.2-1b",
    ).configOverrides,
    { modelSelection: role },
  );
});

test("role defaults and response timeouts round-trip through the personal file; old files still parse", async () => {
  const oldFile = {
    schemaVersion: 1,
    config: {
      providerConfigRules: {
        providerRules: [
          {
            providerId: "local",
            config: {
              group: "standard-personal",
              api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:8080/v1" },
            },
          },
        ],
      },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
      defaultModelSelection: { providerId: "local", modelId: "m" },
    },
  };
  const decodedOld = decodeProviderConfigFile(oldFile);
  assert.equal(decodedOld.modelRoleDefaults, undefined);
  assert.equal(decodedOld.providers.get("local")?.api?.responseTimeoutMs, undefined);
  assert.deepEqual(
    encodeProviderConfigFile(decodedOld),
    oldFile,
    "files without the new fields are rewritten unchanged",
  );

  const newFile = structuredClone(oldFile) as typeof oldFile & {
    config: { modelRoleDefaults?: unknown };
  };
  (
    newFile.config.providerConfigRules.providerRules[0]!.config.api as Record<string, unknown>
  ).responseTimeoutMs = 1_800_000;
  newFile.config.modelRoleDefaults = {
    title: { providerId: "local", modelId: "small", options: { reasoningLevel: "default" } },
  };
  const decoded = decodeProviderConfigFile(newFile);
  assert.equal(decoded.providers.get("local")?.api?.responseTimeoutMs, 1_800_000);
  assert.deepEqual(decoded.modelRoleDefaults, newFile.config.modelRoleDefaults);
  assert.deepEqual(encodeProviderConfigFile(decoded), newFile);
  // Remote provisioning carries the same personal envelope.
  assert.equal(providerProvisioningPersonalConfigSchema.safeParse(newFile.config).success, true);

  const tooShort = structuredClone(newFile);
  (
    tooShort.config.providerConfigRules.providerRules[0]!.config.api as Record<string, unknown>
  ).responseTimeoutMs = 10;
  assert.throws(() => decodeProviderConfigFile(tooShort));
});

test("role defaults are saved per role in the personal file and validated by the service", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-role-defaults-"));
  try {
    const filePath = join(dir, "personal.json");
    await writeFile(
      filePath,
      JSON.stringify({
        schemaVersion: 1,
        config: {
          providerConfigRules: { providerRules: [] },
          modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
          defaultModelSelection: { providerId: "ollama", modelId: "qwen3:27b" },
        },
      }),
    );
    const personal = new NodePersonalProviderConfigRepository({
      filePath,
      pollingIntervalMs: false,
    });
    const repository = new NodeModelSelectionConfigRepository({ personalRepository: personal });
    const title = {
      providerId: "llama-cpp",
      modelId: "llama-3.2-1b",
      options: { reasoningLevel: "default" },
    };
    const facade = {
      getView: () => ({ revision: 1, providers: [] }),
      getRoleDefaultsView: (defaults: never) => projectModelRoleDefaults(registry, defaults),
      onDidChange: () => () => {},
    };
    const service = createModelSelectionService(facade as never, async () => {}, repository);
    const view = await service.setRoleDefault("title", title);
    assert.deepEqual(
      view.roles.find((entry) => entry.role === "title"),
      { role: "title", status: "available", selection: title },
    );
    await assert.rejects(
      service.setRoleDefault("compaction", { providerId: "gone", modelId: "x" }),
      /not available/,
    );
    await assert.rejects(service.setRoleDefault("nope" as never, null), /Unknown model role/);
    // Row 3042: the source-control writer role saves and reads back like every other role.
    const writerView = await service.setRoleDefault("sourceControlWriter", title);
    assert.deepEqual(
      writerView.roles.find((entry) => entry.role === "sourceControlWriter"),
      { role: "sourceControlWriter", status: "available", selection: title },
    );
    await service.setRoleDefault("sourceControlWriter", null);
    const saved = JSON.parse(await readFile(filePath, "utf8"));
    assert.deepEqual(saved.config.modelRoleDefaults, { title });
    assert.deepEqual(
      saved.config.defaultModelSelection,
      { providerId: "ollama", modelId: "qwen3:27b" },
      "chat default kept",
    );
    await service.setRoleDefault("title", null);
    const cleared = JSON.parse(await readFile(filePath, "utf8"));
    assert.equal(
      "modelRoleDefaults" in cleared.config,
      false,
      "clearing the last role leaves no field",
    );
    service.dispose();
    repository.dispose();
    personal.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("response timeout defaults: provider value, runtime default, local minimum", () => {
  assert.equal(
    resolveProviderResponseTimeoutMs({ configuredMs: 5_000, baseUrl: "http://127.0.0.1:11434/v1" }),
    5_000,
  );
  assert.equal(
    resolveProviderResponseTimeoutMs({
      baseUrl: "https://api.example.com/v1",
      runtimeDefaultMs: 600_000,
    }),
    600_000,
  );
  assert.equal(
    resolveProviderResponseTimeoutMs({
      baseUrl: "http://192.168.1.20:8080/v1",
      runtimeDefaultMs: 600_000,
    }),
    LOCAL_PROVIDER_RESPONSE_TIMEOUT_MS,
  );
  assert.equal(
    resolveProviderResponseTimeoutMs({ baseUrl: "http://127.0.0.1:8080/v1", runtimeDefaultMs: 0 }),
    0,
  );
});

test(
  "a provider's response timeout bounds the wait for the first token per request",
  { timeout: 30_000 },
  async () => {
    const FIRST_TOKEN_DELAY_MS = 2_500;
    const server = createServer(async (request, response) => {
      for await (const _chunk of request) {
        /* Drain the request body. */
      }
      // Simulates a local model still processing the prompt: nothing is sent until the delay passes.
      await new Promise((resolve) => setTimeout(resolve, FIRST_TOKEN_DELAY_MS));
      if (response.destroyed) return;
      const base = { id: "slow", model: "slow-model", created: 1, object: "chat.completion.chunk" };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: "late answer" }, finish_reason: null }] })}\n\n`,
      );
      response.write(
        `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } })}\n\n`,
      );
      response.end("data: [DONE]\n\n");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const createSlowModel = (responseTimeoutMs: number) => {
      const config = createRegistryProviderConfig(
        new ProviderConfig({
          group: "standard-personal",
          access: new ApiKeyAccessConfig(),
          api: new ProviderApiConfig({
            type: "openai-chat-completions",
            baseUrl: `http://127.0.0.1:${address.port}/v1`,
            responseTimeoutMs,
          }),
        }),
      );
      if (!config.ok) throw new Error(JSON.stringify(config.issues));
      // The adapter's own default is far longer: only the provider value can explain the outcome.
      const adapter = new AiSdkModelAdapter({
        env: {},
        retry: { maxAttempts: 1 },
        streamIdleTimeoutMs: 600_000,
      });
      return adapter.createModel({
        providerId: "slow-local",
        modelId: "slow-model",
        providerConfig: config.config,
        modelConfig: {
          enabled: true,
          properties: {
            contextWindow: 8192,
            requiresMfjsToolSchema: false,
            inputFormat: { supportsText: true },
            outputFormat: { supportsText: true },
            supportsToolCall: false,
            supportsJsonSchemaOutput: false,
            supportsNativeWebSearch: false,
            supportsMidConversationSystem: true,
          },
          optionSpecs: {
            maxOutputTokens: { max: 128, map: "{}" },
            reasoningLevel: { values: ["default"], map: "{}" },
          },
        } as never,
        options: { maxOutputTokens: 64, reasoningLevel: "default" },
      });
    };
    const input = { messages: [{ role: "user", content: "Hello" }] } as never;
    const drain = async (model: ReturnType<typeof createSlowModel>) => {
      const events: Array<{ type?: string; error?: unknown; text?: string; delta?: string }> = [];
      for await (const event of model.streamText(input)) events.push(event as never);
      return events;
    };
    try {
      const started = Date.now();
      const stalled = await drain(createSlowModel(1_000)).then(
        (events) => ({ threw: undefined, events }),
        (error: unknown) => ({ threw: error, events: [] }),
      );
      const elapsed = Date.now() - started;
      const failure =
        stalled.threw ?? stalled.events.find((event) => event.type === "error")?.error;
      assert.ok(failure, "a response slower than the provider timeout fails the request");
      assert.match(String((failure as Error).message ?? failure), /stall|no event received|idle/i);
      assert.ok(
        elapsed < FIRST_TOKEN_DELAY_MS,
        `failed after ${elapsed}ms, before the first token arrived`,
      );

      const completed = await drain(createSlowModel(10_000));
      assert.equal(
        completed.some((event) => event.type === "error"),
        false,
      );
      assert.match(JSON.stringify(completed), /late answer/);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  },
);
