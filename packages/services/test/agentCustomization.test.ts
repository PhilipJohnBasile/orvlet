// Run with: pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/agentCustomization.test.ts
// specs/prompt-templates.md and specs/stream-rules.md: the Host service that reads and writes the
// customization files: locked sections refused, invalid rules refused, project rules gated by folder
// trust and never read for a remote identity, and the skill usage record.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAgentCustomizationService } from "../src/agent-customization/agentCustomizationService.js";

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "orvlet-customization-"));
  const storage = join(home, ".orvlet");
  const project = join(home, "project");
  await mkdir(join(storage, "cli"), { recursive: true });
  await mkdir(project, { recursive: true });
  const service = createAgentCustomizationService({
    storageRoot: async () => storage,
    env: { HOME: home },
    now: () => 1_800_000_000_000,
  });
  return { home, storage, project, service, cleanup: () => rm(home, { recursive: true, force: true }) };
}

test("prompt templates: saving an editable section, refusing a locked one, resetting", async () => {
  const f = await fixture();
  try {
    assert.deepEqual((await f.service.getPromptTemplates()).file, { version: 1, global: {}, profiles: {} });
    await f.service.savePromptTemplate({ scope: "reviewer", sectionId: "communication", text: "Be terse." });
    const stored = JSON.parse(await readFile(join(f.storage, "prompt-templates.json"), "utf8"));
    assert.deepEqual(stored.profiles, { reviewer: { communication: "Be terse." } });
    await assert.rejects(
      f.service.savePromptTemplate({ scope: "global", sectionId: "identity", text: "Anything goes." }),
      /locked/u,
    );
    const reset = await f.service.savePromptTemplate({ scope: "reviewer", sectionId: "communication", text: null });
    assert.deepEqual(reset.file.profiles, {});
  } finally {
    await f.cleanup();
  }
});

test("stream rules: invalid rules are refused; project rules need a trusted folder", async () => {
  const f = await fixture();
  try {
    await assert.rejects(
      f.service.saveStreamRules({
        scope: "user",
        file: { version: 1, rules: [{ id: "bad", match: "regex", pattern: "(a+)+", correction: "x" }] },
      }),
      /Nested quantifiers/u,
    );
    const rule = { id: "no-todos", match: "phrase" as const, pattern: "TODO: implement", correction: "Implement it." };
    const saved = await f.service.saveStreamRules({ scope: "project", workspacePath: f.project, file: { version: 1, rules: [rule] } });
    assert.equal(saved.project?.exists, true);
    assert.equal(saved.project?.trusted, false, "without a trust file nothing is trusted (specs/project-config-trust.md)");
    assert.deepEqual(JSON.parse(await readFile(join(f.project, ".orvlet", "stream-rules.json"), "utf8")).rules, [rule]);

    await writeFile(
      join(f.home, ".orvlet", "cli", "folder-trust.json"),
      JSON.stringify({ version: 1, migrated: true, folders: { [f.project]: { decision: "untrusted", decidedAt: 1, source: "settings" } } }),
    );
    const untrusted = await f.service.getStreamRules({ workspacePath: f.project });
    assert.equal(untrusted.project?.trusted, false);
    await writeFile(
      join(f.home, ".orvlet", "cli", "folder-trust.json"),
      JSON.stringify({ version: 1, migrated: true, folders: { [f.project]: { decision: "trusted", decidedAt: 1, source: "settings" } } }),
    );
    assert.equal((await f.service.getStreamRules({ workspacePath: f.project })).project?.trusted, true);

    const remote = await f.service.getStreamRules({ workspacePath: f.project, workspaceIdentity: "remote:ssh:host:/project" });
    assert.equal(remote.project, undefined, "a remote identity is never read from this Host's disk");
    await assert.rejects(
      f.service.saveStreamRules({ scope: "project", workspacePath: f.project, workspaceIdentity: "remote:ssh:host:/project", file: { version: 1, rules: [] } }),
      /local project/u,
    );
  } finally {
    await f.cleanup();
  }
});

test("skill usage: an absent file reads as empty; a stored file is returned validated", async () => {
  const f = await fixture();
  try {
    assert.deepEqual(await f.service.getSkillUsage(), { version: 1, since: 1_800_000_000_000, skills: {} });
    await writeFile(
      join(f.storage, "skill-usage.json"),
      JSON.stringify({ version: 1, since: 5, skills: { "/a/SKILL.md": { name: "a", count: 2, lastUsedAt: 9 }, bad: {} } }),
    );
    assert.deepEqual(await f.service.getSkillUsage(), { version: 1, since: 5, skills: { "/a/SKILL.md": { name: "a", count: 2, lastUsedAt: 9 } } });
  } finally {
    await f.cleanup();
  }
});

test("subagent limits: global default, project override, clearing, refusal and a corrupt file kept", async () => {
  const f = await fixture();
  try {
    const target = { workspacePath: f.project };
    assert.equal((await f.service.getSubagentLimits(target)).effective.allowed, true);
    await f.service.saveSubagentLimits({ ...target, save: { scope: "global", value: { allowed: true, maxConcurrent: 6 } } });
    const withProject = await f.service.saveSubagentLimits({
      ...target,
      save: { scope: "project", projectKey: f.project, value: { maxConcurrent: 2 } },
    });
    assert.equal(withProject.effective.maxConcurrent, 2);
    assert.equal(withProject.effective.source.maxConcurrent, "project");
    // A remote identity of the same path has its own (empty) override.
    const remote = await f.service.getSubagentLimits({ workspacePath: f.project, workspaceIdentity: "ssh://h/p" });
    assert.equal(remote.effective.maxConcurrent, 6);
    const cleared = await f.service.saveSubagentLimits({
      ...target,
      save: { scope: "project", projectKey: f.project, value: null },
    });
    assert.equal(cleared.effective.maxConcurrent, 6);
    assert.equal(cleared.effective.source.maxConcurrent, "global");
    await assert.rejects(
      f.service.saveSubagentLimits({ ...target, save: { scope: "global", value: { maxConcurrent: 40 } } }),
      /1 to 16/u,
    );
    await writeFile(join(f.storage, "subagent-limits.json"), "{broken", "utf8");
    assert.equal((await f.service.getSubagentLimits(target)).invalid, true);
    await assert.rejects(
      f.service.saveSubagentLimits({ ...target, save: { scope: "global", value: { allowed: false } } }),
      /could not be read/u,
    );
    assert.equal(await readFile(join(f.storage, "subagent-limits.json"), "utf8"), "{broken", "the unreadable file is left alone");
  } finally {
    await f.cleanup();
  }
});

test("design gate: on by default, stored only when turned off, an unreadable file is kept", async () => {
  const f = await fixture();
  try {
    assert.deepEqual(await f.service.getDesignGate(), { enabled: true, invalid: false });
    assert.deepEqual(await f.service.saveDesignGate({ enabled: false }), { enabled: false, invalid: false });
    assert.deepEqual(JSON.parse(await readFile(join(f.storage, "design-gate.json"), "utf8")), { version: 1, enabled: false });
    assert.deepEqual(await f.service.saveDesignGate({ enabled: true }), { enabled: true, invalid: false });
    assert.deepEqual(JSON.parse(await readFile(join(f.storage, "design-gate.json"), "utf8")), { version: 1 });
    await writeFile(join(f.storage, "design-gate.json"), "{broken", "utf8");
    assert.deepEqual(await f.service.getDesignGate(), { enabled: true, invalid: true });
    await assert.rejects(f.service.saveDesignGate({ enabled: false }), /could not be read/u);
    assert.equal(await readFile(join(f.storage, "design-gate.json"), "utf8"), "{broken");
  } finally {
    await f.cleanup();
  }
});
