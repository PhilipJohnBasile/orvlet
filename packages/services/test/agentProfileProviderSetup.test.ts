import "../../ui/test/domGlobals.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { agentProfileCredentialStore, agentProfileHomeKey, agentProfileProviderConfigPath, type ProviderCredentialStore } from "@orvlet/provider-node";
import type { MainAgentProfileSnapshot } from "@orvlet/shared/agent-profiles";
import type { OrvletSessionInfo } from "@orvlet/shared";
import { createProviderConfigRuntime } from "../src/model-provider/providerConfigRuntime.ts";
import { createProviderRuntimeFromConfigRuntime } from "../src/model-provider/providerRuntime.ts";
import { createAgentProfileProviderSettings } from "../src/model-provider/agentProfileProviderRuntime.ts";
import { createRendererCredentialService } from "../src/credential/credentialService.ts";
import { AgentProfileProviderSetup } from "../../ui/src/settings/model-provider-section/AgentProfileProviderSetup.tsx";

HTMLElement.prototype.scrollIntoView = () => {};

const builtin = join(process.cwd(), "config/provider/orvlet-builtin.json");
const synthetic = "synthetic-profile-setup-key";
test("generic renderer credential RPC cannot load, save or delete the profile backing namespace", async () => {
  const values = new Map<string, string>(); let calls = 0;
  const backend: ProviderCredentialStore = { async load(key) { calls++; return values.get(key) ?? null; },
    async save(key, value) { calls++; values.set(key, value); }, async delete(key) { calls++; values.delete(key); } };
  const scoped = agentProfileCredentialStore("a".repeat(32), backend);
  await scoped.save("provider:00000000-0000-0000-0000-000000000001", synthetic);
  const key = [...values.keys()][0]!; assert.ok(key.startsWith("provider:agent-profile:"));
  const renderer = createRendererCredentialService(backend); calls = 0;
  await assert.rejects(renderer.load(key), /private/); await assert.rejects(renderer.save(key, "synthetic-change"), /private/);
  await assert.rejects(renderer.delete(key), /private/); assert.equal(calls, 0); assert.equal(values.get(key), synthetic);
});
async function fixture(run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>, identity?: string) {
  const f = await setup(identity);
  try { await run(f); } finally { f.runtime.dispose(); await rm(f.root, { recursive: true, force: true }); }
}
async function setup(identity?: string) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-profile-setup-")); const cli = join(root, "cli");
  await mkdir(join(cli, "session-agent-profiles"), { recursive: true });
  const workspace = { workspacePath: join(root, "project"), ...(identity ? { workspaceIdentity: identity, remoteSessionId: "remote-session-A" } : {}) };
  const profiles: MainAgentProfileSnapshot[] = ["alpha", "beta"].map(name => {
    const profile = { version: 1 as const, id: `custom:${name}`, name, source: "user" as const,
      instructions: "Synthetic fixture.", toolDisallowlist: [], readOnly: false, planOnStart: false, providerIsolation: "profile" as const };
    return { ...profile, profileHomeKey: agentProfileHomeKey(profile, workspace) };
  });
  const snapshot = (name = "alpha") => join(cli, "session-agent-profiles", `${name}.json`);
  for (const p of profiles) await writeFile(snapshot(p.name), JSON.stringify(p));
  const values = new Map<string, string>(); const calls: string[] = []; let intercept: (() => Promise<void>) | undefined;
  const store: ProviderCredentialStore = {
    async load(key) { calls.push(`load:${key}`); await intercept?.(); return values.get(key) ?? null; },
    async save(key, value) { calls.push(`save:${key}`); values.set(key, value); await intercept?.(); },
    async delete(key) { calls.push(`delete:${key}`); values.delete(key); },
  };
  const owner = async (input: { sessionId: string; workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string }) => {
    if (!profiles.some(p => p.name === input.sessionId) || input.workspacePath !== workspace.workspacePath ||
      (input.workspaceIdentity?.trim() || input.workspacePath) !== (workspace.workspaceIdentity?.trim() || workspace.workspacePath) || input.remoteSessionId !== workspace.remoteSessionId) throw new Error("Wrong workspace.");
  };
  const config = createProviderConfigRuntime({ orvletBuiltinFilePath: builtin, personalFilePath: join(root, "global.json"),
    credentialStore: store, watch: false, personalPollingIntervalMs: false });
  const runtime = createProviderRuntimeFromConfigRuntime({ configRuntime: config,
    agentProfiles: createAgentProfileProviderSettings({ cliStorageRoot: cli, orvletBuiltinFilePath: builtin, credentialStore: store, assertSessionOwner: owner }) });
  await runtime.start();
  const service = runtime.providerSettings; const target = { ...workspace, sessionId: "alpha" };
  const load = () => service.getAgentProfileProviderSettings(target);
  const input = async () => ({ ...target, ...await load(), providerId: "fixture", modelId: "fixture-model", baseUrl: "http://127.0.0.1:9/alpha/v1", apiKey: synthetic });
  const save = async () => { const data = await input(); const { profileName: _profileName, hasApiKey: _hasApiKey, ...write } = data; return service.saveAgentProfileProvider(write); };
  const configPath = agentProfileProviderConfigPath(cli, profiles[0]!.profileHomeKey!);
  return { root, cli, workspace, profiles, snapshot, values, calls, runtime, service, target, load, input, save, configPath,
    setIntercept(value: typeof intercept) { intercept = value; } };
}

test("public settings facade saves a secret-free profile config and preserves an empty replacement", async () => {
  await fixture(async f => {
    const loaded = await f.load(); assert.equal(loaded.hasApiKey, false);
    const saved = await f.save(); assert.equal(saved.hasApiKey, true);
    const raw = await readFile(f.configPath, "utf8"); assert.ok(!raw.includes(synthetic)); assert.ok(!JSON.stringify(saved).includes(synthetic));
    assert.ok(f.calls.every(call => call.includes(`agent-profile:${f.profiles[0]!.profileHomeKey}:`)));
    const { profileName: _profileName, hasApiKey: _hasApiKey, ...data } = { ...f.target, ...saved };
    f.calls.length = 0; await f.service.saveAgentProfileProvider({ ...data, apiKey: "", baseUrl: "http://127.0.0.1:9/changed/v1" });
    assert.equal(f.calls.length, 0, "empty replacement preserves the key without decryption");
    const before = await readFile(f.configPath, "utf8");
    await assert.rejects(f.service.saveAgentProfileProvider({ ...data, apiKey: "synthetic-stale" }), /changed/);
    const current = await f.load();
    await assert.rejects(f.service.saveAgentProfileProvider({ ...data, providerRevision: current.providerRevision, baseUrl: "https://fixture.invalid/v1?api-key=synthetic-url" }), /cannot contain credentials/);
    assert.equal(await readFile(f.configPath, "utf8"), before);
    assert.equal(await readFile(join(f.root, "global.json"), "utf8").catch(() => "missing"), "missing");
  });
});

test("setup rejects missing, corrupt, unopted, changed and wrong-workspace snapshots before mutation", async () => {
  await fixture(async f => {
    const { profileName: _profileName, hasApiKey: _hasApiKey, ...data } = await f.input();
    const raw = await readFile(f.snapshot(), "utf8");
    for (const content of ["invalid", JSON.stringify({ ...JSON.parse(raw), providerIsolation: undefined }), raw + " "]) {
      await writeFile(f.snapshot(), content);
      await assert.rejects(f.service.saveAgentProfileProvider(data));
      assert.equal(f.calls.length, 0);
    }
    await rm(f.snapshot()); await assert.rejects(f.service.saveAgentProfileProvider(data));
    await writeFile(f.snapshot(), raw); await assert.rejects(f.service.saveAgentProfileProvider({ ...data, workspaceIdentity: "ssh:other" }));
    f.setIntercept(async () => { await writeFile(f.snapshot(), raw + " "); });
    await assert.rejects(f.service.saveAgentProfileProvider(data));
    assert.equal(await readFile(f.configPath, "utf8").catch(() => "missing"), "missing", "late credential completion cannot commit a changed snapshot");
  });
});

test("setup keeps remote identities distinct and refuses linked profile storage", async () => {
  await fixture(async f => {
    await f.save(); const before = await readFile(f.configPath, "utf8"); const count = f.calls.length;
    await assert.rejects(f.service.getAgentProfileProviderSettings({ ...f.target, workspaceIdentity: "ssh:B" }));
    await assert.rejects(f.service.getAgentProfileProviderSettings({ ...f.target, remoteSessionId: "remote-session-B" }));
    assert.equal(f.calls.length, count);
    const outside = join(f.root, "outside.json"); await writeFile(outside, before); await rm(f.configPath); await symlink(outside, f.configPath);
    await assert.rejects(f.load(), /Linked|unavailable/); assert.equal(await readFile(outside, "utf8"), before);
  }, "ssh:A");
});

async function choose(container: HTMLElement, title: string) {
  await act(async () => container.querySelector('[aria-label="Profile task"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  const option = Array.from(document.querySelectorAll('[role="option"]')).find(item => item.textContent === title);
  assert.ok(option); await act(async () => option.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  await act(async () => {
    for (let i = 0; i < 100 && !container.querySelector("form"); i++) await new Promise(resolve => setTimeout(resolve, 5));
  });
  assert.ok(container.querySelector("form"), "selected profile settings finish loading");
}
function enter(container: HTMLElement, label: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
test("mounted setup saves through the public facade, masks/clears keys and ignores a late prior-profile save", async () => {
  await fixture(async f => {
    const container = document.createElement("div"); document.body.appendChild(container); const root = createRoot(container);
    const sessions = f.profiles.map(p => ({ sessionId: p.name, title: p.name })) as OrvletSessionInfo[];
    let gate: Promise<void> | undefined; let release!: () => void;
    const settingsService = { getAgentProfileProviderSettings: f.service.getAgentProfileProviderSettings,
      async saveAgentProfileProvider(input: Parameters<typeof f.service.saveAgentProfileProvider>[0]) {
        const result = await f.service.saveAgentProfileProvider(input); await gate; return result;
      } };
    try {
      await act(async () => root.render(React.createElement(AgentProfileProviderSetup, { settingsService,
        sessionService: { listSessions: async () => sessions }, workspace: f.workspace })));
      await choose(container, "alpha");
      await act(async () => { enter(container, "Profile provider ID", "fixture"); enter(container, "Profile model ID", "fixture-model");
        enter(container, "Profile endpoint", "http://127.0.0.1:9/alpha/v1"); enter(container, "Profile replacement API key", synthetic); });
      assert.equal(container.querySelector('[aria-label="Profile replacement API key"]')!.getAttribute("type"), "password");
      await act(async () => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
      for (let i = 0; i < 100 && container.querySelector<HTMLInputElement>('[aria-label="Profile replacement API key"]')!.value; i++) {
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
      }
      assert.equal(container.querySelector<HTMLInputElement>('[aria-label="Profile replacement API key"]')!.value, "");
      assert.equal((await f.load()).hasApiKey, true); assert.ok(!container.textContent!.includes(synthetic));
      gate = new Promise(resolve => { release = resolve; });
      await act(async () => { enter(container, "Profile replacement API key", "synthetic-next"); container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
      await choose(container, "beta");
      await act(async () => { release(); });
      assert.equal(container.querySelector<HTMLInputElement>('[aria-label="Profile replacement API key"]')!.value, "");
      assert.ok(!container.textContent!.includes("Saved. Reopen"), "prior profile completion does not update the selected profile");
    } finally { release?.(); await act(async () => root.unmount()); container.remove(); }
  });
});
