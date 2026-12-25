// Run with: pnpm exec tsx --test tests/provider-accounts-per-task.test.ts
// specs/provider-account-switcher.md "Per-task account": one provider with two accounts with
// distinct keys in the real personal provider repository, the real Host task index and the real
// Host request-auth resolver, and the real model adapter against a local OpenAI-compatible server.
// Each pinned task's requests carry its own account's key and headers whatever the active account
// is; an unpinned task follows the active account; the pin survives reopening the task index; a
// removed pinned account fails closed. Nothing contacts a real provider.
import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runWithModelInvocationContext } from "../apps/orvlet-cli/packages/contracts/dist/index.js";
import { AiSdkModelAdapter } from "../apps/orvlet-cli/packages/adapters/src/model/runner.ts";
import {
  ApiKeyAccessConfig,
  createRegistryProviderConfig,
  ModelConfigRules,
  ProviderApiConfig,
  ProviderConfig,
  ProviderConfigMap,
  type ApiKeyAccessConfigObject,
} from "../packages/provider/src/index.ts";
import {
  NodePersonalProviderConfigRepository,
  type ProviderCredentialStore,
} from "../packages/provider-node/src/index.ts";
import { createProviderRequestAuthResolver } from "../packages/services/src/model-provider/providerRequestAuth.ts";
import { TaskIndexRepo } from "../packages/services/src/session/taskIndexRepo.ts";
import {
  orvletProviderRuntimeHeadersRequestParamsSchema,
  type OrvletProviderRuntimeHeadersRequestParams,
} from "../packages/shared/src/index.ts";

const providerId = "accounts-example";
const KEY_PERSONAL = "synthetic-pertask-key-personal-0001a2b";
const KEY_WORK = "synthetic-pertask-key-work-00000003c4d";
const ORG_WORK = "org-synthetic-pertask-work";
const ID_PERSONAL = "a-000000000001";
const ID_WORK = "a-000000000002";
const WORKSPACE = "/qa/project";
const REMOTE_IDENTITY = "remote:ssh:build-host:/qa/project";
type Accounts = NonNullable<ApiKeyAccessConfigObject["accounts"]>;

function baseConfig(baseUrl: string) {
  return new ProviderConfig({
    group: "standard-personal",
    access: new ApiKeyAccessConfig({ apiKey: KEY_PERSONAL }),
    api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl }),
    personalModelIds: ["fixture-model"],
    modelOrder: ["fixture-model"],
  });
}

function fakeStore() {
  const values = new Map<string, string>();
  const store: ProviderCredentialStore = {
    async load(key) {
      return values.get(key) ?? null;
    },
    async save(key, value) {
      values.set(key, value);
    },
    async delete(key) {
      values.delete(key);
    },
  };
  return { values, store };
}

function saveOverlay(
  repository: NodePersonalProviderConfigRepository,
  access: Partial<ApiKeyAccessConfigObject>,
  api?: { headers: Record<string, string> },
) {
  return repository.update((current) => {
    const rule = current.providers.getRule(providerId)!;
    return {
      ...current,
      providers: current.providers.setRule({
        ...rule,
        config: new ProviderConfig({
          ...rule.config,
          access: new ApiKeyAccessConfig({ ...rule.config.access!.toJSON(), ...access }),
          ...(api ? { api: new ProviderApiConfig({ ...rule.config.api!.toJSON(), ...api }) } : {}),
        }),
      }),
    };
  });
}

function createModel(config: ProviderConfig) {
  const registry = createRegistryProviderConfig(config);
  if (!registry.ok) throw new Error(JSON.stringify(registry.issues));
  const adapter = new AiSdkModelAdapter({ env: {}, retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false } });
  return adapter.createModel({
    providerId,
    modelId: "fixture-model",
    providerConfig: registry.config,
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
      optionSpecs: { maxOutputTokens: { max: 128, map: "{}" }, reasoningLevel: { values: ["default"], map: "{}" } },
    } as never,
    options: { maxOutputTokens: 64, reasoningLevel: "default" },
  });
}

/** The Host side: the real resolver over a registry view of the current file and the real task index. */
function createHost(current: () => ProviderConfig, store: ProviderCredentialStore, taskIndex: () => TaskIndexRepo) {
  const model = { config: { enabled: true } };
  let providerView: { config: ProviderConfig } | undefined;
  let viewSource: ProviderConfig | undefined;
  const resolve = createProviderRequestAuthResolver({
    start: async () => {},
    registry: {
      // The registry object changes identity whenever the provider file changes, like the real one.
      getProvider: (id: string) => {
        if (id !== providerId) return undefined;
        const config = current();
        if (config !== viewSource) {
          viewSource = config;
          providerView = { config };
        }
        return providerView;
      },
      getModel: (id: string, modelId: string) => (id === providerId && modelId === "fixture-model" ? model : undefined),
    } as never,
    credentialStore: store,
    readTaskProviderAccount: (scope) => taskIndex().getTaskProviderAccount(scope),
  });
  /** The refresher the agent runtime uses for every model attempt of one task. */
  return (task: { sessionId: string; workspaceIdentity?: string }) =>
    async (input: { credentialBinding?: OrvletProviderRuntimeHeadersRequestParams["credentialBinding"]; providerId: string; modelId: string }) => {
      const request: OrvletProviderRuntimeHeadersRequestParams = {
        requestId: `r-${task.sessionId}`,
        sessionId: task.sessionId,
        reason: "model-request",
        workspace: {
          workspacePath: WORKSPACE,
          ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
          workspaceKey: task.workspaceIdentity ?? WORKSPACE,
        },
        providerId: input.providerId,
        modelSelection: { providerId: input.providerId, modelId: input.modelId },
        ...(input.credentialBinding ? { credentialBinding: input.credentialBinding } : {}),
      };
      if (!orvletProviderRuntimeHeadersRequestParamsSchema.safeParse(request).success) throw new Error("invalid params");
      const response = await resolve(request);
      if (!response.headersApplied) throw new Error(response.errorMessage ?? "no auth");
      return response;
    };
}

async function drain(model: ReturnType<typeof createModel>, refresh: ReturnType<ReturnType<typeof createHost>>) {
  let text = "";
  let error: unknown;
  await runWithModelInvocationContext({ refreshRuntimeHeadersBeforeAttempt: refresh } as never, async () => {
    try {
      for await (const event of model.streamText({ messages: [{ role: "user", content: "Hi" }] } as never)) {
        const typed = event as { type?: string; text?: string; error?: unknown };
        if (typed.type === "text_delta") text += typed.text ?? "";
        if (typed.type === "error") error = typed.error ?? event;
      }
    } catch (caught) {
      error = caught;
    }
  });
  return { text, error: error === undefined ? undefined : String((error as Error)?.message ?? JSON.stringify(error)) };
}

async function withServer(run: (baseUrl: string, captured: IncomingHttpHeaders[]) => Promise<void>) {
  const captured: IncomingHttpHeaders[] = [];
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) {
      // Drain the body.
    }
    captured.push(request.headers);
    const base = { id: "chatcmpl-fixture", model: "fixture-model", created: 1, object: "chat.completion.chunk" };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    await run(`http://127.0.0.1:${address.port}/v1`, captured);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test("each pinned task sends its own account's key; switching the active account changes only unpinned tasks", { timeout: 60_000 }, async () => {
  await withServer(async (baseUrl, captured) => {
    const directory = await mkdtemp(join(tmpdir(), "orvlet-provider-accounts-per-task-"));
    const { store } = fakeStore();
    const repository = new NodePersonalProviderConfigRepository({
      filePath: join(directory, "providers.json"),
      credentialStore: store,
      pollingIntervalMs: false,
    });
    const taskIndexPath = join(directory, "tasks-index.sqlite");
    let taskIndex = new TaskIndexRepo(taskIndexPath);
    try {
      await repository.update(() => ({
        providers: new ProviderConfigMap([{ providerId, providerName: "Accounts", config: baseConfig(baseUrl) }]),
        models: ModelConfigRules.empty(),
        providerOrder: [providerId],
        defaultModelSelection: { providerId, modelId: "fixture-model" },
      }));
      // Two accounts with distinct keys; Work (with an organization header) becomes active.
      const accounts: Accounts = {
        activeId: ID_WORK,
        entries: [
          { id: ID_PERSONAL, name: "Personal" },
          { id: ID_WORK, name: "Work" },
        ],
      };
      let current = (await saveOverlay(repository, { accounts, apiKey: KEY_WORK }, { headers: { "OpenAI-Organization": ORG_WORK } }))
        .providers.get(providerId)!;
      const host = createHost(() => current, store, () => taskIndex);
      const taskPersonal = { sessionId: "sess_personal" };
      const taskWork = { sessionId: "sess_work" };
      const taskFollowing = { sessionId: "sess_following" };
      await taskIndex.setTaskProviderAccount({ taskId: taskPersonal.sessionId, workspacePath: WORKSPACE, providerId, accountId: ID_PERSONAL });
      await taskIndex.setTaskProviderAccount({ taskId: taskWork.sessionId, workspacePath: WORKSPACE, providerId, accountId: ID_WORK });

      // Every task's model is prepared from the agent's projection while Work is active.
      const preparedPersonal = createModel(current);
      const preparedWork = createModel(current);
      const preparedFollowing = createModel(current);
      assert.deepEqual(await drain(preparedPersonal, host(taskPersonal)), { text: "ok", error: undefined });
      assert.deepEqual(await drain(preparedWork, host(taskWork)), { text: "ok", error: undefined });
      assert.deepEqual(await drain(preparedFollowing, host(taskFollowing)), { text: "ok", error: undefined });
      assert.equal(captured[0]!.authorization, `Bearer ${KEY_PERSONAL}`, "the Personal task sends the Personal key");
      assert.equal(captured[0]!["openai-organization"], undefined, "and none of Work's headers");
      assert.equal(captured[1]!.authorization, `Bearer ${KEY_WORK}`);
      assert.equal(captured[1]!["openai-organization"], ORG_WORK);
      assert.equal(captured[2]!.authorization, `Bearer ${KEY_WORK}`, "an unpinned task follows the active account");

      // Switch the active account to Personal elsewhere (Settings).
      current = (await saveOverlay(repository, { accounts: { ...current.access!.accounts!, activeId: ID_PERSONAL } })).providers.get(providerId)!;
      // Pinned tasks keep their accounts, even with models prepared before the switch.
      assert.deepEqual(await drain(preparedPersonal, host(taskPersonal)), { text: "ok", error: undefined });
      assert.deepEqual(await drain(preparedWork, host(taskWork)), { text: "ok", error: undefined });
      assert.equal(captured[3]!.authorization, `Bearer ${KEY_PERSONAL}`);
      assert.equal(captured[4]!.authorization, `Bearer ${KEY_WORK}`, "the switch did not change the Work task");
      assert.equal(captured[4]!["openai-organization"], ORG_WORK);
      // The unpinned task follows the switch; its stale model fails the binding check instead.
      const stale = await drain(preparedFollowing, host(taskFollowing));
      assert.match(stale.error ?? "", /Provider settings changed/u);
      assert.equal(captured.length, 5, "nothing was sent with the stale binding");
      assert.deepEqual(await drain(createModel(current), host(taskFollowing)), { text: "ok", error: undefined });
      assert.equal(captured[5]!.authorization, `Bearer ${KEY_PERSONAL}`);
      // A remote workspace with the same path and task id is a different task: it has no pin.
      assert.deepEqual(
        await drain(createModel(current), host({ sessionId: taskWork.sessionId, workspaceIdentity: REMOTE_IDENTITY })),
        { text: "ok", error: undefined },
      );
      assert.equal(captured[6]!.authorization, `Bearer ${KEY_PERSONAL}`, "a same-path remote task never uses the local pin");

      // The pins survive reopening the task index (a restart).
      taskIndex.close();
      taskIndex = new TaskIndexRepo(taskIndexPath);
      assert.deepEqual(await drain(createModel(current), host(taskWork)), { text: "ok", error: undefined });
      assert.equal(captured[7]!.authorization, `Bearer ${KEY_WORK}`);

      // The task index holds only account ids: no key, header value or credential reference.
      const indexFiles = await readdir(directory);
      for (const name of indexFiles.filter((file) => file.startsWith("tasks-index"))) {
        const bytes = (await readFile(join(directory, name))).toString("latin1");
        for (const secret of [KEY_PERSONAL, KEY_WORK, ORG_WORK, "provider:"]) {
          assert.equal(bytes.includes(secret), false, `${name} contains ${secret}`);
        }
      }

      // Removing the Work account fails the Work task closed; it never falls back to Personal.
      current = (
        await saveOverlay(repository, {
          accounts: { activeId: ID_PERSONAL, entries: current.access!.accounts!.entries.filter((entry) => entry.id === ID_PERSONAL) },
        })
      ).providers.get(providerId)!;
      const removed = await drain(createModel(current), host(taskWork));
      assert.match(removed.error ?? "", /account chosen for this task no longer exists/u);
      assert.equal(captured.length, 8, "nothing was sent for the removed account");
      // A pinned task's request prepared with a reference the provider no longer names (Work was
      // active when it was prepared) is refused, although the task's own account still exists.
      const removedBinding = await drain(preparedPersonal, host(taskPersonal));
      assert.match(removedBinding.error ?? "", /Provider settings changed/u);
      assert.equal(captured.length, 8, "nothing was sent with a binding to a removed reference");
      // Returning the task to the active account restores it.
      await taskIndex.setTaskProviderAccount({ taskId: taskWork.sessionId, workspacePath: WORKSPACE, providerId, accountId: null });
      assert.deepEqual(await drain(createModel(current), host(taskWork)), { text: "ok", error: undefined });
      assert.equal(captured[8]!.authorization, `Bearer ${KEY_PERSONAL}`);
    } finally {
      taskIndex.close();
      repository.dispose();
      await chmod(directory, 0o700);
      await rm(directory, { recursive: true, force: true });
    }
  });
});
