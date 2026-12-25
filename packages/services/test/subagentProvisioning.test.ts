// Run with: pnpm exec tsx --test packages/services/test/subagentProvisioning.test.ts
// specs/agent-profiles.md "Agent provisioning manifest": real profile files in a disposable home;
// inspection before writing, inactive import and explicit activation, Host-side provider reference
// resolution, export/restart identity, conflicts, revoke provenance and an untouched credential store.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSubagentsService } from "../src/subagents/subagentsService.js";
import { AGENT_PROVISIONING_FORMAT, looksLikeSecret, type ProviderReferenceStatus } from "@orvlet/shared";

const provider = "orvlet" as never;
const STATUS: Record<string, ProviderReferenceStatus> = { "acme-gateway": "ready", "acme-off": "disabled", "acme-broken": "not-ready" };

async function setup(t: test.TestContext) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-provisioning-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  // A stand-in for the OS-backed credential store files: provisioning must never touch them.
  const credentialDir = join(home, ".orvlet", "provider-credentials");
  await mkdir(credentialDir, { recursive: true });
  await writeFile(join(credentialDir, "provider-a.bin"), "opaque-credential-bytes");
  const resolved: string[][] = [];
  const open = () =>
    createSubagentsService({
      homeDir: home,
      isDesktopRuntime: true,
      resolveProviderReferences: async (ids) => {
        resolved.push([...ids]);
        return Object.fromEntries(ids.map((id) => [id, STATUS[id] ?? "missing"]));
      },
    });
  return { home, credentialDir, open, resolved, agentsDir: join(home, ".orvlet", "agents") };
}

const entry = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  description: `${name} agent`,
  systemPrompt: `You are ${name}.`,
  tools: ["Read", "Grep"],
  ...extra,
});
const manifest = (agents: unknown[], org = "Acme IT") =>
  JSON.stringify({ format: AGENT_PROVISIONING_FORMAT, version: 1, organization: { name: org }, agents });

async function snapshot(dir: string) {
  const out: Record<string, string> = {};
  for (const name of await readdir(dir)) out[name] = await readFile(join(dir, name), "utf8");
  return out;
}
const userAgents = async (service: ReturnType<typeof createSubagentsService>) =>
  (await service.list({ workspacePath: "", mode: "settingsUserOnly" })).userAgents;

test("the plan shows every entry for inspection and resolves provider references on the Host, writing nothing", async (t) => {
  const { open, resolved } = await setup(t);
  const service = open();
  const text = manifest([
    entry("finance-analyst", {
      credentialReferences: [{ provider: "acme-gateway" }, { provider: "acme-off" }, { provider: "acme-broken" }, { provider: "nowhere" }],
      modelSelection: { providerId: "acme-gateway", modelId: "fin-1", options: { reasoningLevel: "high" } },
      defaultPermissionMode: "ask",
      permissionMode: "plan",
      skills: ["ledger"],
      disallowedTools: ["Bash"],
    }),
  ]);
  const { plan } = await service.planProvisioningImport({ text });
  assert.equal(plan.length, 1);
  const item = plan[0]!;
  assert.equal(item.action, "create");
  assert.deepEqual(item.references, [
    { provider: "acme-gateway", status: "ready" },
    { provider: "acme-off", status: "disabled" },
    { provider: "acme-broken", status: "not-ready" },
    { provider: "nowhere", status: "missing" },
  ]);
  assert.deepEqual(item.needsSetup, ["acme-off", "acme-broken", "nowhere"]);
  // Instructions, identity, provider, tools and permissions are all in the plan for the UI to show.
  assert.equal(item.entry?.systemPrompt, "You are finance-analyst.");
  assert.deepEqual(item.entry?.modelSelection, { providerId: "acme-gateway", modelId: "fin-1", options: { reasoningLevel: "high" } });
  assert.deepEqual(item.entry?.disallowedTools, ["Bash"]);
  assert.equal(item.entry?.permissionMode, "plan");
  assert.deepEqual(resolved.at(-1)?.sort(), ["acme-broken", "acme-gateway", "acme-off", "nowhere"]);
  assert.equal((await userAgents(service)).length, 0, "planning writes nothing");
});

test("imported profiles are written inactive and only become active by explicit activation", async (t) => {
  const { open, agentsDir } = await setup(t);
  const service = open();
  const applied = await service.applyProvisioningImport({ text: manifest([entry("support-triage"), entry("legal-review")]), provider });
  assert.deepEqual(applied.results.map((r) => r.outcome), ["created", "created"]);
  assert.deepEqual((await readdir(agentsDir)).sort(), ["legal-review.md", "support-triage.md"]);
  let agents = await userAgents(service);
  assert.deepEqual(agents.map((a) => [a.name, a.enabled]).sort(), [["legal-review", false], ["support-triage", false]], "inactive after import");
  const listed = await service.listProvisionedAgents();
  assert.deepEqual(listed.agents.map((a) => [a.name, a.active, a.pendingActivation, a.organization]), [
    ["legal-review", false, true, "Acme IT"],
    ["support-triage", false, true, "Acme IT"],
  ]);
  assert.match(listed.agents[0]!.id, /^[0-9a-f-]{36}$/u);
  assert.equal(listed.agents[0]!.profile.systemPrompt, "You are legal-review.");

  const after = await service.activateProvisionedAgent({ name: "support-triage" });
  assert.deepEqual(after.agents.map((a) => [a.name, a.active, a.pendingActivation]), [["legal-review", false, true], ["support-triage", true, false]]);
  agents = await userAgents(service);
  assert.deepEqual(agents.map((a) => [a.name, a.enabled]).sort(), [["legal-review", false], ["support-triage", true]]);
  await assert.rejects(service.activateProvisionedAgent({ name: "personal" }), /not imported/u);

  // Replacing an active profile from a manifest makes it inactive again until it is checked.
  const changed = manifest([entry("support-triage", { systemPrompt: "Changed by IT." })]);
  const replaced = await service.applyProvisioningImport({ text: changed, provider, resolutions: { "support-triage": "replace" } });
  assert.equal(replaced.results[0]!.outcome, "replaced");
  assert.equal((await userAgents(service)).find((a) => a.name === "support-triage")!.enabled, false);
});

test("export keeps a stable local identity across exports and restarts; the manifest plans as unchanged", async (t) => {
  const { open, credentialDir, home } = await setup(t);
  const credentialsBefore = await snapshot(credentialDir);
  const service = open();
  const text = manifest([
    entry("finance-analyst", {
      credentialReferences: [{ provider: "acme-gateway" }],
      defaultPermissionMode: "ask",
      permissionMode: "plan",
      color: "green",
      skills: ["ledger", "reports"],
      disallowedTools: ["Bash", "Write"],
      promptProfile: "compact",
      maxTurns: 12,
      memory: "user",
      modelSelection: { providerId: "acme-gateway", modelId: "fin-1", options: { reasoningLevel: "high" } },
      description: 'Quotes "money" questions: answers; # not a comment',
      systemPrompt: "Line one.\n\nLine two with `code` and a colon: yes.",
    }),
  ]);
  await service.applyProvisioningImport({ text, provider });
  const first = await service.exportProvisioningManifest({ organizationName: "Acme IT" });
  const second = await open().exportProvisioningManifest({ organizationName: "Acme IT" });
  const id = (JSON.parse(first.text) as { agents: { id: string }[] }).agents[0]!.id;
  assert.equal((JSON.parse(second.text) as { agents: { id: string }[] }).agents[0]!.id, id, "same identity after a restart");
  assert.match(first.text, /acme-gateway/u);
  const restarted = open();
  const replan = await restarted.planProvisioningImport({ text: first.text });
  assert.deepEqual(replan.plan.map((p) => p.action), ["unchanged"], JSON.stringify(replan.plan));
  assert.equal((await restarted.listProvisionedAgents()).agents[0]!.id, id);
  assert.match(await readFile(join(home, ".orvlet", "agent-provisioning.json"), "utf8"), new RegExp(id, "u"));
  assert.deepEqual(await snapshot(credentialDir), credentialsBefore, "credential store untouched");
});

test("a manifest can only narrow: Full access, Edit automatically and auto are refused", async (t) => {
  const { open } = await setup(t);
  const service = open();
  const text = manifest([
    entry("full-access", { defaultPermissionMode: "full" }),
    entry("edit-default", { defaultPermissionMode: "edit" }),
    entry("auto-agent", { permissionMode: "auto" }),
    entry("ask-default", { defaultPermissionMode: "ask" }),
  ]);
  const { plan } = await service.planProvisioningImport({ text });
  assert.deepEqual(plan.map((p) => `${p.name}:${p.action}`), ["full-access:invalid", "edit-default:invalid", "auto-agent:invalid", "ask-default:create"]);
});

test("the secret check covers every string field and common token shapes", async (t) => {
  const { open, agentsDir } = await setup(t);
  const service = open();
  const secrets: Record<string, Record<string, unknown>> = {
    "s-tools": { tools: ["Read", "glpat-abcdefghijklmnopqrst"] },
    "s-skills": { skills: ["hf_abcdefghijklmnopqrstuvwxyz0123"] },
    "s-disallowed": { disallowedTools: ["sk_live_abcdefghijklmnop1234"] },
    "s-model": { modelSelection: { providerId: "acme", modelId: "github_pat_11ABCDEFG0123456789_abcdefghij" } },
    "s-jwt": { systemPrompt: "Use eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U please." },
    "s-password": { description: "Log in with password: hunter2xyz" },
    "s-reference": { credentialReferences: [{ provider: "sk-abcdefghijklmnopqrstuvwxyz123456" }] },
    "s-openai": { systemPrompt: "Key sk-abcdefghijklmnopqrstuvwxyz123456." },
    "s-unknown": { apiKey: "ghp_abcdefghijklmnopqrstuvwxyz0123456789" },
  };
  const text = manifest([...Object.entries(secrets).map(([name, extra]) => entry(name, extra)), entry("clean-agent")]);
  const { plan } = await service.planProvisioningImport({ text });
  const invalid = plan.filter((p) => p.action === "invalid");
  assert.deepEqual(invalid.map((p) => p.name).sort(), Object.keys(secrets).sort());
  for (const item of invalid) {
    assert.match(item.reason ?? "", /must not contain a secret/u, `${item.name}: ${item.reason}`);
    assert.doesNotMatch(item.reason ?? "", /glpat-|hf_|sk_live|github_pat|eyJ|hunter2|sk-abc|ghp_/u, "the secret itself is never echoed");
  }
  await assert.rejects(service.planProvisioningImport({ text: manifest([entry("x-y-z")], "Acme glpat-abcdefghijklmnopqrst") }), /secret/u);
  const applied = await service.applyProvisioningImport({ text, provider });
  assert.deepEqual(applied.results.filter((r) => r.outcome === "created").map((r) => r.name), ["clean-agent"]);
  for (const file of await readdir(agentsDir)) {
    const content = await readFile(join(agentsDir, file), "utf8");
    assert.equal(looksLikeSecret(content), false, file);
  }
  assert.equal(looksLikeSecret("a plain sentence about passwords"), false);
});

test("provider references refuse paths; reserved names are compared without case", async (t) => {
  const { open } = await setup(t);
  const service = open();
  const text = manifest([
    entry("slash-ref", { credentialReferences: [{ provider: "acme/gateway" }] }),
    entry("dots-ref", { credentialReferences: [{ provider: "acme..gateway" }] }),
    entry("explore"),
    entry("GENERAL-PURPOSE"),
    entry("fine-ref", { credentialReferences: [{ provider: "acme.gateway:eu-1" }] }),
  ]);
  const { plan } = await service.planProvisioningImport({ text });
  assert.deepEqual(plan.map((p) => `${p.name}:${p.action}`), ["slash-ref:invalid", "dots-ref:invalid", "explore:invalid", "GENERAL-PURPOSE:invalid", "fine-ref:create"]);
});

test("values that would not come back the same from a profile file are refused, never silently changed", async (t) => {
  const { open } = await setup(t);
  const service = open();
  const text = manifest([
    entry("backslash-tool", { tools: ["Read\\nWrite"] }),
    entry("newline-tool", { tools: ["Read\nWrite"] }),
    entry("backslash-model", { modelSelection: { providerId: "acme", modelId: "fin\\n1" } }),
    entry("newline-description", { description: "one\ntwo" }),
  ]);
  const { plan } = await service.planProvisioningImport({ text });
  assert.deepEqual(plan.map((p) => p.action), ["invalid", "invalid", "invalid", "invalid"]);
});

test("conflicts never overwrite silently; keep-both copy names stay unique and within the name limit", async (t) => {
  const { open, agentsDir } = await setup(t);
  const service = open();
  const long = "a".repeat(46) + "-xyz"; // 50 characters
  await service.applyProvisioningImport({ text: manifest([entry("legal-review"), entry(long)]), provider });
  const changed = manifest([
    entry("legal-review", { systemPrompt: "Changed by IT." }),
    entry("legal-review", { systemPrompt: "Second copy." }),
    entry(long, { systemPrompt: "Changed long." }),
  ]);
  const plan = await service.planProvisioningImport({ text: changed });
  assert.deepEqual(plan.plan.map((p) => `${p.name}:${p.action}`), ["legal-review:conflict", "legal-review:duplicate", `${long}:conflict`]);
  const skipped = await service.applyProvisioningImport({ text: changed, provider });
  assert.deepEqual(skipped.results.filter((r) => r.outcome === "skipped").map((r) => r.name), ["legal-review", long]);
  const both = { "legal-review": "keep-both" as const, [long]: "keep-both" as const };
  const first = await service.applyProvisioningImport({ text: changed, provider, resolutions: both });
  const second = await service.applyProvisioningImport({ text: changed, provider, resolutions: both });
  const saved = [...first.results, ...second.results].filter((r) => r.outcome === "kept-both").map((r) => r.savedAs!);
  assert.equal(new Set(saved).size, 4, `distinct copies: ${saved}`);
  assert.ok(saved.every((name) => name.length <= 50), `${saved}`);
  assert.ok(saved.includes("legal-review-imported") && saved.includes("legal-review-imported-2"));
  const files = await readdir(agentsDir);
  assert.equal(files.length, 6, `${files}`);
  // The replaced original stays restorable.
  const replaced = await service.applyProvisioningImport({ text: changed, provider, resolutions: { "legal-review": "replace" } });
  assert.equal(replaced.results.find((r) => r.outcome === "replaced")?.name, "legal-review");
  const current = (await userAgents(service)).find((a) => a.name === "legal-review")!;
  assert.equal(current.systemPrompt, "Changed by IT.");
  assert.equal((await service.listAgentRevisions({ filePath: current.path })).revisions.length, 1);
});

test("an entry cannot take the identity of another local profile", async (t) => {
  const { open } = await setup(t);
  const service = open();
  await service.applyProvisioningImport({ text: manifest([entry("owner-agent")]), provider });
  const id = (await service.listProvisionedAgents()).agents[0]!.id;
  const { plan } = await service.planProvisioningImport({ text: manifest([entry("thief-agent", { id })]) });
  assert.equal(plan[0]!.action, "invalid");
  assert.match(plan[0]!.reason ?? "", /belongs to the local profile owner-agent/u);
});

test("revoke removes only what this manifest provisioned and kept identical; credentials and other profiles stay", async (t) => {
  const { open, credentialDir, agentsDir } = await setup(t);
  const service = open();
  const text = manifest([entry("hr-onboarding"), entry("it-helpdesk"), entry("ghost-agent"), entry("my-twin"), entry("auto-local")]);
  await service.applyProvisioningImport({ text: manifest([entry("hr-onboarding"), entry("it-helpdesk"), entry("auto-local")]), provider });
  // A personal profile with the same content as a manifest entry, never provisioned.
  await service.createAgent({ config: { name: "my-twin", description: "my-twin agent", systemPrompt: "You are my-twin.", tools: ["Read", "Grep"] }, provider });
  // Another organization's manifest cannot revoke these.
  const foreign = await service.revokeProvisioning({ text: manifest([entry("hr-onboarding")], "Someone Else") });
  assert.deepEqual(foreign.results.map((r) => r.outcome), ["kept-not-provisioned"]);
  const helpdesk = (await userAgents(service)).find((a) => a.name === "it-helpdesk")!;
  await service.updateAgent({ agentId: helpdesk.id, oldFilePath: helpdesk.path, provider, config: { name: "it-helpdesk", description: "edited", systemPrompt: "Edited by user." } });
  // A local `permissionMode: auto` is a difference too.
  const auto = (await userAgents(service)).find((a) => a.name === "auto-local")!;
  await service.updateAgent({ agentId: auto.id, oldFilePath: auto.path, provider, config: { name: "auto-local", description: "auto-local agent", systemPrompt: "You are auto-local.", tools: ["Read", "Grep"], permissionMode: "auto" } });
  const credentialsBefore = await snapshot(credentialDir);

  const revoked = await service.revokeProvisioning({ text });
  assert.deepEqual(revoked.results.map((r) => `${r.name}:${r.outcome}`), [
    "hr-onboarding:removed",
    "it-helpdesk:kept-modified",
    "ghost-agent:absent",
    "my-twin:kept-not-provisioned",
    "auto-local:kept-modified",
  ]);
  assert.deepEqual((await readdir(agentsDir)).sort(), ["auto-local.md", "it-helpdesk.md", "my-twin.md"]);
  const deleted = await service.listDeletedAgents({ scope: "user" });
  assert.deepEqual(deleted.agents.map((a) => a.name), ["hr-onboarding"], "removed profile stays restorable");
  assert.deepEqual(await snapshot(credentialDir), credentialsBefore, "credential store untouched");
});
