// Run with: pnpm exec tsx --test packages/services/test/subagentRevisions.test.ts
// specs/agent-profiles.md "Revisions": edits, renames and deletes from Settings keep the previous
// file as a revision; a revision can be viewed and restored; deleted profiles can be brought back;
// nothing outside the scope's agents folder can be read, restored or deleted.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSubagentsService } from "../src/subagents/subagentsService.js";
import { MAX_AGENT_REVISIONS, recordAgentRevision } from "../src/subagents/subagentRevisions.js";

async function setup(t: test.TestContext) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-agent-revisions-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const service = createSubagentsService({ homeDir: home });
  const agents = join(home, ".orvlet", "agents");
  return { home, service, agents };
}

const config = (description: string, systemPrompt = "Review carefully.") => ({
  name: "code-reviewer",
  description,
  systemPrompt,
});

test("edits keep the previous version; a revision is viewed and restored", async (t) => {
  const { service, agents, home } = await setup(t);
  const created = await service.createAgent({ config: config("First"), provider: "orvlet" as never });
  const filePath = created.agent.path;
  assert.equal(filePath, join(agents, "code-reviewer.md"));
  assert.deepEqual((await service.listAgentRevisions({ filePath })).revisions, [], "creating keeps nothing");

  await service.updateAgent({ agentId: created.agent.id, config: config("Second"), oldFilePath: filePath, provider: "orvlet" as never });
  await service.updateAgent({ agentId: created.agent.id, config: config("Second"), oldFilePath: filePath, provider: "orvlet" as never });
  await service.updateAgent({ agentId: created.agent.id, config: config("Third", "Be brief."), oldFilePath: filePath, provider: "orvlet" as never });
  const { revisions } = await service.listAgentRevisions({ filePath });
  assert.deepEqual(
    revisions.map((entry) => [entry.reason, entry.description]),
    [
      ["edit", "Second"],
      ["edit", "First"],
    ],
    "newest first; an unchanged save keeps nothing",
  );
  const first = revisions[1]!;
  const { content } = await service.getAgentRevision({ filePath, revisionId: first.id });
  assert.match(content, /description: "First"/);

  const restored = await service.restoreAgentRevision({ filePath, revisionId: first.id, provider: "orvlet" as never, agentId: created.agent.id });
  assert.equal(restored.agent.description, "First");
  assert.match(await readFile(filePath, "utf8"), /description: "First"/);
  const after = (await service.listAgentRevisions({ filePath })).revisions;
  assert.equal(after[0]?.reason, "restore");
  assert.equal(after[0]?.description, "Third", "the version replaced by the restore is kept");
  // Revisions live under the storage root, not next to the profile.
  assert.ok((await stat(join(home, ".orvlet", "agent-revisions"))).isDirectory());
});

test("delete keeps the file restorable; rename keeps the old file", async (t) => {
  const { service, agents } = await setup(t);
  const created = await service.createAgent({ config: config("Keep me"), provider: "orvlet" as never });
  await service.deleteAgent({ agentId: created.agent.id, filePath: created.agent.path });
  await assert.rejects(stat(created.agent.path), /ENOENT/);
  const { agents: deleted } = await service.listDeletedAgents({});
  assert.equal(deleted.length, 1);
  assert.equal(deleted[0]?.name, "code-reviewer");
  assert.equal(deleted[0]?.latest.reason, "delete");
  await service.restoreAgentRevision({ filePath: deleted[0]!.filePath, revisionId: deleted[0]!.latest.id, provider: "orvlet" as never });
  assert.match(await readFile(created.agent.path, "utf8"), /Keep me/);
  assert.deepEqual((await service.listDeletedAgents({})).agents, []);

  const renamed = await service.updateAgent({
    agentId: created.agent.id,
    config: { ...config("Renamed"), name: "strict-reviewer" },
    oldFilePath: created.agent.path,
    provider: "orvlet" as never,
  });
  assert.equal(renamed.agent.path, join(agents, "strict-reviewer.md"));
  const old = await service.listDeletedAgents({});
  assert.equal(old.agents[0]?.name, "code-reviewer");
  assert.equal(old.agents[0]?.latest.reason, "rename");
});

test("workspace profiles keep their revisions outside the project", async (t) => {
  const { service, home } = await setup(t);
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  const created = await service.createAgent({ config: config("Project one"), provider: "orvlet" as never, scope: "workspace", workspacePath: project });
  await service.updateAgent({
    agentId: created.agent.id,
    config: config("Project two"),
    oldFilePath: created.agent.path,
    provider: "orvlet" as never,
    scope: "workspace",
    workspacePath: project,
  });
  const { revisions } = await service.listAgentRevisions({ filePath: created.agent.path, scope: "workspace", workspacePath: project });
  assert.equal(revisions[0]?.description, "Project one");
  await assert.rejects(stat(join(project, ".orvlet", "agent-revisions")), /ENOENT/);
  // The user scope cannot read a workspace profile's revisions.
  await assert.rejects(service.listAgentRevisions({ filePath: created.agent.path }), /not an agent profile of that scope/);
});

// Probes from the independent review of P13b (scratch-ledger/verify-p13b/del.probe.test.mts).
test("delete and rename only touch real profile files of the scope", async (t) => {
  const { service, home, agents } = await setup(t);
  await mkdir(agents, { recursive: true });
  const victim = join(home, "victim.md");
  await writeFile(victim, "keep me");
  const elsewhere = join(home, "elsewhere", ".orvlet", "agents");
  await mkdir(elsewhere, { recursive: true });
  await writeFile(join(elsewhere, "x.md"), "other project agent");
  const docs = join(home, "docs");
  await mkdir(docs);
  await writeFile(join(docs, "notes.md"), "precious");
  await mkdir(join(home, "proj", ".orvlet"), { recursive: true });
  await symlink(docs, join(home, "proj", ".orvlet", "agents"));
  await symlink(victim, join(agents, "linked.md"));
  for (const filePath of [
    join(agents, "..", "..", "victim.md"),
    join(elsewhere, "x.md"),
    join(agents, "x.txt"),
    join(home, "proj", ".orvlet", "agents", "notes.md"),
    join(agents, "linked.md"),
  ]) {
    await assert.rejects(service.deleteAgent({ agentId: "x", filePath, workspacePath: join(home, "proj") }), /not an agent profile/, filePath);
  }
  assert.equal(await readFile(victim, "utf8"), "keep me");
  assert.equal(await readFile(join(docs, "notes.md"), "utf8"), "precious");
  assert.equal(await readFile(join(elsewhere, "x.md"), "utf8"), "other project agent");
  await assert.rejects(
    service.updateAgent({ agentId: "x", config: config("Probe"), oldFilePath: victim, provider: "orvlet" as never }),
    /not an agent profile/,
  );
  assert.equal(await readFile(victim, "utf8"), "keep me");
  await assert.rejects(stat(join(agents, "code-reviewer.md")), /ENOENT/, "nothing written");
  // A project profile is deleted when the project is named.
  const project = join(home, "real-project");
  await mkdir(project);
  const created = await service.createAgent({ config: config("P"), provider: "orvlet" as never, scope: "workspace", workspacePath: project });
  await assert.rejects(service.deleteAgent({ agentId: created.agent.id, filePath: created.agent.path }), /not an agent profile/);
  await service.deleteAgent({ agentId: created.agent.id, filePath: created.agent.path, workspacePath: project });
  await assert.rejects(stat(created.agent.path), /ENOENT/);
});

test("paths outside the agents folder are refused", async (t) => {
  const { service, home } = await setup(t);
  const secret = join(home, "notes.md");
  await writeFile(secret, "secret");
  await assert.rejects(service.listAgentRevisions({ filePath: secret }), /not an agent profile/);
  await assert.rejects(service.getAgentRevision({ filePath: secret, revisionId: "0000000000001-0000-edit" }), /not an agent profile/);
  await assert.rejects(service.deleteAgent({ agentId: "x", filePath: secret }), /not an agent profile/);
  assert.equal(await readFile(secret, "utf8"), "secret");
  await assert.rejects(
    service.getAgentRevision({ filePath: join(home, ".orvlet", "agents", "a.md"), revisionId: "../../x" }),
    /Unknown revision/,
  );
});

test("a revision that no longer parses is refused; history is capped", async (t) => {
  const { service, home, agents } = await setup(t);
  const filePath = join(agents, "broken.md");
  await mkdir(agents, { recursive: true });
  const root = join(home, ".orvlet", "agent-revisions");
  const id = await recordAgentRevision(root, filePath, "not a profile", "edit", 1);
  await assert.rejects(service.restoreAgentRevision({ filePath, revisionId: id, provider: "orvlet" as never }));
  await assert.rejects(stat(filePath), /ENOENT/, "nothing was written");
  for (let index = 0; index < MAX_AGENT_REVISIONS + 5; index += 1) {
    await recordAgentRevision(root, filePath, `v${index}`, "edit", 1_000 + index);
  }
  const { revisions } = await service.listAgentRevisions({ filePath });
  assert.equal(revisions.length, MAX_AGENT_REVISIONS);
  assert.equal(revisions[0]?.savedAt, 1_000 + MAX_AGENT_REVISIONS + 4);
});
