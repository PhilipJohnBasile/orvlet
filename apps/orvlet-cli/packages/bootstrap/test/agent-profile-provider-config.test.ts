import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ApiKeyAccessConfig, ModelConfigRules, ProviderApiConfig, ProviderConfig, ProviderConfigMap } from "@orvlet/provider";
import {
  agentProfileCredentialBindingRef, agentProfileHomeKey, agentProfileProviderConfigPath,
  openAgentProfileProviderRuntime, type ProviderCredentialStore,
} from "@orvlet/provider-node";
import { AiSdkModelAdapter } from "@orvlet/adapters/model";
import { resolveWorkspaceKey, orvletProviderRuntimeHeadersRequestParamsSchema } from "@orvlet/shared";
import type { MainAgentProfileSnapshot } from "@orvlet/shared/agent-profiles";
import { parseAgentProfileFromMarkdown } from "../../core/src/subagent/profile.ts";
import { createAgentProfileProviderAuth, createAgentProfileProviderSettings } from "../../../../../packages/services/src/model-provider/agentProfileProviderRuntime.ts";
import { createProviderConfigRuntime } from "../../../../../packages/services/src/model-provider/providerConfigRuntime.ts";
import { createProviderRuntimeFromConfigRuntime } from "../../../../../packages/services/src/model-provider/providerRuntime.ts";
import { createProviderRequestAuthResolver } from "../../../../../packages/services/src/model-provider/providerRequestAuth.ts";
import { createOrvletApp } from "../src/app/create-app.ts";
import { establishSessionAgentProfile, inheritSessionAgentProfile, writeSessionAgentProfile } from "../src/orvlet-protocol/session-agent-profile.ts";

const providerId = "fixture";
const modelId = "fixture-model";
const secrets = { global: "synthetic-global-key", alpha: "synthetic-alpha-key", beta: "synthetic-beta-key" };
const builtin = join(process.cwd(), "config/provider/orvlet-builtin.json");

function update(name: keyof typeof secrets) {
  return {
    providers: new ProviderConfigMap([{ providerId, templateId: "local-openai-compatible", providerName: "Fixture", enabled: true,
      config: new ProviderConfig({ group: "standard-personal", access: new ApiKeyAccessConfig({ apiKey: secrets[name] }),
        api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl: `http://127.0.0.1:9/${name}/v1` }), personalModelIds: [modelId] }) }]),
    models: ModelConfigRules.empty(), defaultModelSelection: { providerId, modelId },
  };
}

async function fixture(run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const f = await setup();
  try { await run(f); } finally { f.global.dispose(); for (const p of f.scopes) p.runtime.dispose(); await rm(f.root, { recursive: true, force: true }); }
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row251-"));
  const storage = join(root, ".orvlet"); const cli = join(storage, "cli"); const project = join(root, "project");
  await mkdir(cli, { recursive: true }); await mkdir(project);
  const values = new Map<string, string>(); const loads: string[] = [];
  let intercept: (() => Promise<void>) | undefined;
  const store: ProviderCredentialStore = {
    async load(k) { loads.push(k); await intercept?.(); return values.get(k) ?? null; },
    async save(k, v) { values.set(k, v); }, async delete(k) { values.delete(k); },
  };
  const env = { HOME: root, USERPROFILE: root, PATH: process.env.PATH, TMPDIR: tmpdir(),
    ORVLET_DATA_BASE_DIR: root, ORVLET_STORAGE_DIR: storage, ORVLET_SESSION_DB_PATH: join(storage, "sessions.db"),
    ORVLET_BUILTIN_PROVIDER_CONFIG_FILE: builtin, ORVLET_PERSONAL_PROVIDER_CONFIG_FILE: join(storage, "provider_config.json") };
  // Every process-level loader in this disposable test process sees only the fixture home.
  Object.assign(process.env, env);
  const globalConfig = createProviderConfigRuntime({ orvletBuiltinFilePath: builtin, personalFilePath: env.ORVLET_PERSONAL_PROVIDER_CONFIG_FILE,
    credentialStore: store, watch: false, personalPollingIntervalMs: false });
  const profiles: MainAgentProfileSnapshot[] = []; const scopes: Awaited<ReturnType<typeof openAgentProfileProviderRuntime>>[] = [];
  const global = createProviderRuntimeFromConfigRuntime({ configRuntime: globalConfig,
    agentProfiles: createAgentProfileProviderSettings({ cliStorageRoot: cli, orvletBuiltinFilePath: builtin, credentialStore: store,
      async assertSessionOwner(input) {
        assert.equal(input.workspacePath, project); assert.equal(input.workspaceIdentity, undefined);
        assert.ok(profiles.some(profile => profile.name === input.sessionId));
      } }) });
  await global.start(); await globalConfig.personalRepository.update(() => update("global")); await global.registryService.refresh();
  for (const name of ["alpha", "beta"] as const) {
    const profile = await establishSessionAgentProfile({ cliStorageRoot: cli, storageRoot: storage, workingDirectory: project,
      sessionId: name, requestedId: `custom:${name}`, resume: false,
      profiles: [{ name, description: name, source: "user", systemPrompt: "Read only.", tools: ["Read"], providerIsolation: "profile" }] });
    assert.ok(profile); profiles.push(profile);
    const target = { sessionId: name, workspacePath: project };
    const loaded = await global.providerSettings.getAgentProfileProviderSettings(target);
    await global.providerSettings.saveAgentProfileProvider({ ...target, profileRevision: loaded.profileRevision, providerRevision: loaded.providerRevision,
      providerId, modelId, baseUrl: `http://127.0.0.1:9/${name}/v1`, apiKey: secrets[name] });
    const scoped = await openAgentProfileProviderRuntime({ cliStorageRoot: cli, profileHomeKey: profile.profileHomeKey!, orvletBuiltinFilePath: builtin, credentialStore: store });
    scopes.push(scoped);
  }
  const workspace = { workspacePath: project, workspaceKey: resolveWorkspaceKey({ workspacePath: project }) };
  const resolveAuth = createProviderRequestAuthResolver({ start: () => global.start(), registry: global.registryService, credentialStore: store,
    resolveAgentProfileAuth: createAgentProfileProviderAuth({ cliStorageRoot: cli, orvletBuiltinFilePath: builtin, credentialStore: store }) });
  const request = (i: number, overrides = {}) => {
    const ref = scopes[i]!.runtime.registryService.getProvider(providerId)!.config.access.credentialRef!;
    return orvletProviderRuntimeHeadersRequestParamsSchema.parse({ requestId: `request-${i}`, sessionId: profiles[i]!.name, workspace,
      modelSelection: { providerId, modelId }, providerId, reason: "model-request",
      credentialBinding: { credentialRef: agentProfileCredentialBindingRef(profiles[i]!.profileHomeKey!, ref),
        apiType: "openai-chat-completions", baseUrl: `http://127.0.0.1:9/${profiles[i]!.name}/v1` }, ...overrides });
  };
  return { root, cli, storage, project, store, values, loads, env, global, profiles, scopes, workspace, request, resolveAuth,
    setIntercept(value: typeof intercept) { intercept = value; } };
}

function transport(hits: Array<{ url: string; authorization: string | null }>) {
  return async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers); hits.push({ url: String(input), authorization: headers.get("authorization") });
    const base = { id: "synthetic", created: 1, model: modelId, object: "chat.completion.chunk" };
    const chunk = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    return new Response(chunk({ role: "assistant", content: "Synthetic fixture." }, null) + chunk({}, "stop") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } });
  };
}

test("public selected model requests use two profile configs and keys with the same provider id", async () => {
  await fixture(async f => {
    const hits: Array<{ url: string; authorization: string | null }> = [];
    f.loads.length = 0;
    const apps: Awaited<ReturnType<typeof createOrvletApp>>[] = [];
    try { for (const profile of f.profiles) {
      const app = await createOrvletApp({ env: f.env, mainAgentProfile: profile, providerRegistry: f.global.registryService,
        configuredDefaultModelSelection: { providerId, modelId }, modelRoleDefaults: { title: { providerId, modelId } },
        configOverrides: { features: { mcp: false }, hooks: { enabled: false } },
        modelAdapter: new AiSdkModelAdapter({ env: f.env, transport: transport(hits), retry: { maxAttempts: 1 } }),
        sessionId: profile.name as never, skipUserConfig: true,
        runtimeConfig: { workingDirectory: f.project, mode: "build", modelStreaming: "on", memory: { enabled: false } },
        providerRuntimeHeadersPort: { shouldRefreshBeforeModelRequest: () => true, refreshBeforeModelRequest: async input => f.resolveAuth(
          orvletProviderRuntimeHeadersRequestParamsSchema.parse({ requestId: "public-path", sessionId: input.sessionId,
            workspace: f.workspace, modelSelection: { providerId: input.providerId, modelId: input.modelId }, providerId: input.providerId,
            credentialBinding: input.credentialBinding, reason: input.reason })) },
      });
      apps.push(app);
    }
    for (const i of [0, 1, 0, 1]) {
        const app = apps[i]!;
        assert.equal(app.runtime.getMode(), "build");
        await app.testModelConnectivity({ selection: { providerId, modelId } as never });
        const request = f.request(i);
        const storeKey = `provider:${request.credentialBinding!.credentialRef!}`; const secret = f.values.get(storeKey)!;
        f.values.delete(storeKey);
        const before = hits.length;
        await assert.rejects(app.testModelConnectivity({ selection: { providerId, modelId } as never }), /Provider runtime headers were not applied|authentication|credentials/i);
        assert.equal(hits.length, before, "missing profile credentials fail before transport");
        f.values.set(storeKey, secret);
    }
    } finally { for (const app of apps) await app.close?.(); }
    assert.deepEqual(hits, [
      { url: "http://127.0.0.1:9/alpha/v1/chat/completions", authorization: `Bearer ${secrets.alpha}` },
      { url: "http://127.0.0.1:9/beta/v1/chat/completions", authorization: `Bearer ${secrets.beta}` },
      { url: "http://127.0.0.1:9/alpha/v1/chat/completions", authorization: `Bearer ${secrets.alpha}` },
      { url: "http://127.0.0.1:9/beta/v1/chat/completions", authorization: `Bearer ${secrets.beta}` },
    ]);
    for (const profile of f.profiles) {
      const text = await readFile(agentProfileProviderConfigPath(f.cli, profile.profileHomeKey!), "utf8");
      assert.ok(!Object.values(secrets).some(secret => text.includes(secret)));
    }
    assert.ok(f.loads.every(k => k.startsWith("provider:agent-profile:")), "global store namespace was never read by selected requests");
  });
});

test("missing, copied global/other-profile refs and wrong-provider payloads never fall back", async () => {
  await fixture(async f => {
    f.loads.length = 0;
    const a = f.request(0); assert.equal((await f.resolveAuth(a)).headersApplied, true);
    const storageKey = `provider:${a.credentialBinding!.credentialRef!}`; const original = f.values.get(storageKey)!;
    f.values.delete(storageKey); assert.equal((await f.resolveAuth(a)).headersApplied, false);
    const globalRef = f.global.registryService.getProvider(providerId)!.config.access.credentialRef!;
    for (const ref of [globalRef, f.request(1).credentialBinding!.credentialRef!]) {
      assert.equal((await f.resolveAuth({ ...a, credentialBinding: { ...a.credentialBinding!, credentialRef: ref } })).headersApplied, false);
    }
    f.values.set(storageKey, JSON.stringify({ ...JSON.parse(original), providerId: "wrong-provider" }));
    assert.equal((await f.resolveAuth(a)).headersApplied, false);
    f.values.set(storageKey, original);
    const path = agentProfileProviderConfigPath(f.cli, f.profiles[0]!.profileHomeKey!);
    const text = await readFile(path, "utf8"); const copied = JSON.parse(text);
    copied.config.providerConfigRules.providerRules[0].config.access.credentialRef = globalRef;
    await writeFile(path, JSON.stringify(copied));
    const copiedRequest = { ...a, credentialBinding: { ...a.credentialBinding!,
      credentialRef: agentProfileCredentialBindingRef(f.profiles[0]!.profileHomeKey!, globalRef) } };
    assert.equal((await f.resolveAuth(copiedRequest)).headersApplied, false, "copying a global reference into a profile file never reads its global namespace");
    await writeFile(path, text);
    assert.ok(f.loads.every(k => k.startsWith(`provider:agent-profile:${f.profiles[0]!.profileHomeKey}:`)));
  });
});

test("snapshot removal, corruption, mutation and provider mutation suppress late credentials", async () => {
  await fixture(async f => {
    const snapshot = join(f.cli, "session-agent-profiles", "alpha.json"); const raw = await readFile(snapshot, "utf8");
    const a = f.request(0);
    await rm(snapshot); assert.equal((await f.resolveAuth(a)).headersApplied, false);
    await writeFile(snapshot, "invalid"); assert.equal((await f.resolveAuth(a)).headersApplied, false);
    await writeFile(snapshot, raw);
    f.setIntercept(async () => { await writeFile(snapshot, raw + " "); });
    assert.equal((await f.resolveAuth(a)).headersApplied, false);
    f.setIntercept(undefined); await writeFile(snapshot, raw);
    const configPath = agentProfileProviderConfigPath(f.cli, f.profiles[0]!.profileHomeKey!);
    const config = await readFile(configPath, "utf8");
    f.setIntercept(async () => { await writeFile(configPath, config + " "); });
    assert.equal((await f.resolveAuth(a)).headersApplied, false);
  });
});

test("project/plugin/remote identities remain distinct and resume/fork keep the opted-in snapshot", async () => {
  await fixture(async f => {
    const p = f.profiles[0]!; const other = { ...p, source: "project" as const };
    assert.notEqual(agentProfileHomeKey(other, { workspacePath: f.project, workspaceIdentity: "ssh:A" }), agentProfileHomeKey(other, { workspacePath: f.project, workspaceIdentity: "ssh:B" }));
    assert.notEqual(agentProfileHomeKey(p, f.workspace), agentProfileHomeKey({ ...p, pluginId: "fixture@local" }, f.workspace));
    assert.notEqual(agentProfileHomeKey(p, f.workspace), agentProfileHomeKey(other, f.workspace));
    assert.equal(agentProfileHomeKey(other, { workspacePath: f.project, workspaceIdentity: " ssh:A " }), agentProfileHomeKey(other, { workspacePath: f.project, workspaceIdentity: "ssh:A" }));
    const resumed = await establishSessionAgentProfile({ cliStorageRoot: f.cli, storageRoot: f.storage, workingDirectory: f.project,
      sessionId: "alpha", requestedId: undefined, resume: true, profiles: [] });
    assert.deepEqual(resumed, p); assert.deepEqual(await inheritSessionAgentProfile(f.cli, "alpha", "fork"), p);
    await writeSessionAgentProfile(f.cli, "alpha", { ...p, source: "project" });
    assert.equal((await f.resolveAuth(f.request(0))).headersApplied, false, "user home cannot be claimed by a project profile");
    const projectProfile = { ...p, source: "project" as const, id: "custom:remote-docs", name: "Remote docs" };
    const remoteWorkspace = { workspacePath: f.project, workspaceIdentity: "ssh:A" };
    const key = agentProfileHomeKey(projectProfile, remoteWorkspace);
    await writeSessionAgentProfile(f.cli, "remote-a", { ...projectProfile, profileHomeKey: key });
    const remote = await openAgentProfileProviderRuntime({ cliStorageRoot: f.cli, profileHomeKey: key, orvletBuiltinFilePath: builtin, credentialStore: f.store });
    try {
      await remote.runtime.personalRepository.update(() => update("alpha")); await remote.runtime.registryService.refresh();
      const ref = remote.runtime.registryService.getProvider(providerId)!.config.access.credentialRef!;
      const req = f.request(0, { sessionId: "remote-a", workspace: { ...remoteWorkspace, workspaceKey: resolveWorkspaceKey(remoteWorkspace) },
        credentialBinding: { credentialRef: agentProfileCredentialBindingRef(key, ref), apiType: "openai-chat-completions", baseUrl: "http://127.0.0.1:9/alpha/v1" } });
      assert.equal((await f.resolveAuth(req)).headersApplied, true);
      const wrong = { ...remoteWorkspace, workspaceIdentity: "ssh:B" };
      assert.equal((await f.resolveAuth({ ...req, workspace: { ...wrong, workspaceKey: resolveWorkspaceKey(wrong) } })).headersApplied, false,
        "same remote filesystem path cannot authorize the other workspace");
    } finally { remote.runtime.dispose(); }
  });
});

test("linked profile files/directories and invalid configs fail without changing data", async () => {
  await fixture(async f => {
    const key = f.profiles[0]!.profileHomeKey!; const configPath = agentProfileProviderConfigPath(f.cli, key);
    const text = await readFile(configPath, "utf8"); const outside = join(f.root, "outside.json"); await writeFile(outside, text);
    await rm(configPath); await symlink(outside, configPath);
    await assert.rejects(openAgentProfileProviderRuntime({ cliStorageRoot: f.cli, profileHomeKey: key, orvletBuiltinFilePath: builtin }), /Linked/);
    assert.equal((await f.resolveAuth(f.request(0))).headersApplied, false); assert.equal(await readFile(outside, "utf8"), text);
    await rm(configPath); await writeFile(configPath, "invalid");
    await assert.rejects(openAgentProfileProviderRuntime({ cliStorageRoot: f.cli, profileHomeKey: key, orvletBuiltinFilePath: builtin }), /unavailable/);
    assert.equal(await readFile(configPath, "utf8"), "invalid");
    await rm(join(f.cli, "agent-profile-homes", key), { recursive: true });
    const externalDir = join(f.root, "outside"); await mkdir(externalDir); await symlink(externalDir, join(f.cli, "agent-profile-homes", key));
    await assert.rejects(openAgentProfileProviderRuntime({ cliStorageRoot: f.cli, profileHomeKey: key, orvletBuiltinFilePath: builtin }), /Linked/);
  });
});

test("legacy/default profiles keep shared auth, invalid opt-in values refuse and secret writes require storage", async () => {
  await fixture(async f => {
    const p = { ...f.profiles[0]! }; delete p.providerIsolation; await writeSessionAgentProfile(f.cli, "alpha", p);
    const global = f.global.registryService.getProvider(providerId)!;
    const req = f.request(0, { credentialBinding: { credentialRef: global.config.access.credentialRef, apiType: global.config.api.type, baseUrl: global.config.api.baseUrl } });
    const legacy = await f.resolveAuth(req); assert.equal(legacy.headersApplied, true);
    assert.equal(legacy.headersApplied && legacy.requestAuth?.apiKey, secrets.global);
    const parsed = parseAgentProfileFromMarkdown({ source: "user", content: "---\nname: wrong\ndescription: Wrong\nproviderIsolation: shared\n---\nRead." });
    assert.equal(parsed.profile, undefined); assert.equal(parsed.diagnostic?.code, "agent_invalid_provider_isolation");
    const withoutStore = await openAgentProfileProviderRuntime({ cliStorageRoot: f.cli, profileHomeKey: "f".repeat(32), orvletBuiltinFilePath: builtin });
    try { await assert.rejects(withoutStore.runtime.personalRepository.update(() => update("alpha")), /Secure/); }
    finally { withoutStore.runtime.dispose(); }
  });
});

test("keyless selected requests validate config and snapshot freshness without adding authorization", async () => {
  await fixture(async f => {
    const keyed = update("alpha");
    const keyless = { ...keyed, providers: new ProviderConfigMap(keyed.providers.rules().map(rule => ({ ...rule,
      config: new ProviderConfig({ ...rule.config, access: new ApiKeyAccessConfig({ apiKey: "" }) }) }))) };
    await f.scopes[0]!.runtime.personalRepository.update(() => keyless); await f.scopes[0]!.runtime.registryService.refresh();
    assert.equal(Boolean(f.scopes[0]!.runtime.registryService.getProvider(providerId)!.config.access.credentialRef), false);
    const hits: Array<{ url: string; authorization: string | null }> = [];
    const app = await createOrvletApp({ env: f.env, mainAgentProfile: f.profiles[0], providerRegistry: f.global.registryService,
      configuredDefaultModelSelection: { providerId, modelId }, configOverrides: { features: { mcp: false }, hooks: { enabled: false } },
      modelAdapter: new AiSdkModelAdapter({ env: f.env, transport: transport(hits), retry: { maxAttempts: 1 } }),
      sessionId: "alpha" as never, skipUserConfig: true,
      runtimeConfig: { workingDirectory: f.project, mode: "build", modelStreaming: "on", memory: { enabled: false } } });
    try {
      await app.testModelConnectivity({ selection: { providerId, modelId } as never });
      assert.equal(hits.length, 1); assert.equal(hits[0]!.authorization, null);
      const path = agentProfileProviderConfigPath(f.cli, f.profiles[0]!.profileHomeKey!); const raw = await readFile(path, "utf8");
      await writeFile(path, raw + " "); await assert.rejects(app.testModelConnectivity({ selection: { providerId, modelId } as never }));
      await writeFile(path, raw);
      await rm(join(f.cli, "session-agent-profiles", "alpha.json"));
      await assert.rejects(app.testModelConnectivity({ selection: { providerId, modelId } as never }));
      assert.equal(hits.length, 1, "stale config or missing snapshot cannot reach keyless transport");
    } finally { await app.close?.(); }
  });
});
