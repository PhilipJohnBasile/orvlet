// Run with: pnpm exec tsx --test tests/workflow-actor-worktree.test.ts
// Isolated dynamic-workflow actors (specs/worktrees.md, "Dynamic workflow actors"): a CreateWorkflow
// script runs through the real protocol agent (fake desktop Host, scripted model on 127.0.0.1,
// isolated home) in a real Git repository. The Host answers each interaction/requestWorkflowWorktree
// with the real Git worktree service. Two parallel `isolation: "worktree"` actors each run a command
// in their own worktree and return typed results; the task's checkout is untouched and the journal
// records both worktrees. The actor factory then reuses a journaled worktree that still exists and
// creates (and journals) a new one when it was removed.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, readFile, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import test from "node:test";
import { startProtocolAgent, type ModelStep } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";
import { resolveActorWorktree } from "../apps/orvlet-cli/packages/bootstrap/src/app/dynamic-workflow-run-launch.ts";
import { createDynamicWorkflowActorWorktreePort } from "../apps/orvlet-cli/packages/bootstrap/src/app/dynamic-workflow-actor-worktree.ts";
import { InMemoryJournalStore } from "../apps/orvlet-cli/packages/dynamic-workflow/src/engine/journal-memory.ts";
import { createGitWorktreeService } from "../packages/services/src/git/worktreeService.ts";

const exec = promisify(execFile);
type Body = Record<string, unknown>;
const toolNames = (body: Body) => ((body.tools as Array<{ function?: { name?: string } }>) ?? []).map((tool) => tool.function?.name);
// Capability selection (row 317) appends a "Selected for this request" reminder as the last user
// message; it is context for the model, not a new prompt, so the scripted model ignores it.
const messages = (body: Body) =>
  ((body.messages as Array<{ role: string; content?: unknown }>) ?? []).filter(
    (message) => !(message.role === "user" && String(message.content).startsWith("<system-reminder>\nSelected for this request")),
  );
const lastMessage = (body: Body) => JSON.stringify(messages(body).at(-1) ?? {});
const firstUser = (body: Body) => JSON.stringify(messages(body).filter((message) => message.role === "user").slice(0, 2));
const exists = (path: string) => access(path).then(() => true, () => false);

const SCRIPT = `
interface Done {
  /** The file this worker wrote. */
  file: string;
  /** The directory the worker ran in. */
  cwd: string;
}

phase("Work in parallel");
const [alpha, beta] = await Promise.all([
  agent("alpha", { system: "You are worker alpha.", isolation: "worktree", tools: ["Bash"] }).ask<Done>("WORKER-ALPHA: create alpha.txt"),
  agent("beta", { system: "You are worker beta.", isolation: "worktree", tools: ["Bash"] }).ask<Done>("WORKER-BETA: create beta.txt"),
]);
return { alpha, beta };
`;

async function git(cwd: string, ...args: string[]) {
  return (await exec("git", args, { cwd })).stdout.trim();
}

test("parallel isolated actors work in their own worktrees and return typed results", { timeout: 180_000 }, async () => {
  let completionNotice = "";
  const submit = (result: unknown): ModelStep => ({ toolCall: { name: "submit_result", arguments: { result } } });
  const respond = (body: Body): ModelStep => {
    const tools = toolNames(body);
    if (!tools.includes("CreateWorkflow")) {
      const task = firstUser(body);
      const worker = task.includes("WORKER-ALPHA") ? "alpha" : task.includes("WORKER-BETA") ? "beta" : null;
      if (!worker) return { text: "Fixture title" };
      const last = messages(body).at(-1);
      if (last?.role === "tool" && lastMessage(body).includes("submit_result")) return { text: "Submitted." };
      if (last?.role === "tool") {
        const cwd = /CWD=([^\s"\\]+)/u.exec(lastMessage(body))?.[1] ?? "";
        return submit({ file: `${worker}.txt`, cwd });
      }
      return { toolCall: { name: "Bash", arguments: { command: `echo ${worker} > ${worker}.txt && echo CWD=$(pwd -P)`, description: "Write the file" } } };
    }
    if (messages(body).at(-1)?.role === "user" && lastMessage(body).includes("SYSTEM NOTIFICATION")) {
      completionNotice = String(messages(body).at(-1)?.content ?? "");
      return { text: "Workers finished." };
    }
    if (messages(body).at(-1)?.role === "tool") return { text: "Workflow started." };
    return { toolCall: { name: "CreateWorkflow", arguments: { script: SCRIPT } } };
  };

  const harness = await startProtocolAgent(respond, { modelProperties: { contextWindow: 200_000, promptProfile: "full" } });
  const repo = await realpath(harness.home.workspace);
  const managedRoot = join(harness.home.home, "worktrees");
  const worktrees = createGitWorktreeService({ managedRoot: () => managedRoot });
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "initial");
  harness.host.heldServerRequestMethods.add("interaction/requestPermission");
  harness.host.heldServerRequestMethods.add("interaction/requestWorkflowWorktree");
  const worktreeRequests: Array<{ label?: string; workspace: { workspacePath: string } }> = [];
  try {
    const ack = await harness.host.command("createSession", null, { workspaceId: repo, config: { mode: "yolo" }, dynamicWorkflowEnabled: true });
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(sessionId);
    await harness.host.command("sendText", sessionId, { text: "Run two isolated workers." });

    const pending = () => {
      let list: Array<Record<string, unknown>> = [];
      for (const wire of harness.host.frames) {
        if (wire.topic !== `conversation/${sessionId}`) continue;
        const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
        const snapshot = payload?.snapshot as { pendingInteractions?: Array<Record<string, unknown>> } | undefined;
        if (payload?.kind === "snapshot" && snapshot?.pendingInteractions) list = snapshot.pendingInteractions;
        for (const delta of (payload?.deltas ?? []) as Array<{ op?: string; patch?: { pendingInteractions?: Array<Record<string, unknown>> } }>) {
          if (delta.op === "state.updated" && delta.patch?.pendingInteractions) list = delta.patch.pendingInteractions;
        }
      }
      return list;
    };
    const resolved = new Set<string>();
    const answered = new Set<unknown>();
    const done = () => harness.host.rows(sessionId).some((row) => row.kind === "assistantText" && row.text === "Workers finished." && row.state === "complete");
    const started = Date.now();
    while (!done()) {
      assert.ok(Date.now() - started < 150_000, `timed out; notice so far: ${completionNotice}`);
      // The Host creates each worktree with the real Git worktree service.
      for (const request of harness.host.serverRequests) {
        if (request.method !== "interaction/requestWorkflowWorktree" || answered.has(request.id)) continue;
        answered.add(request.id);
        const params = request.params as { label?: string; workspace: { workspacePath: string } } & Record<string, unknown>;
        worktreeRequests.push(params);
        const result = await worktrees.createForWorkflow(params as never);
        harness.host.input.write(`${JSON.stringify({ id: request.id, result })}\n`);
      }
      for (const interaction of pending() as Array<{ interactionId: string; payload: { kind: string; options: Array<{ optionId: string; kind?: string }> } }>) {
        if (resolved.has(interaction.interactionId) || interaction.payload.kind !== "permission") continue;
        resolved.add(interaction.interactionId);
        const allow =
          interaction.payload.options.find((option) => /allow/iu.test(`${option.kind ?? ""} ${option.optionId}`) && !/always|full/iu.test(option.optionId)) ??
          interaction.payload.options[0]!;
        await harness.host.command("resolveInteraction", sessionId, { interactionId: interaction.interactionId, answer: { optionId: allow.optionId } });
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    assert.deepEqual(worktreeRequests.map((request) => request.label).sort(), ["alpha", "beta"]);
    const resultText = /<result>([\s\S]*?)<\/result>/u.exec(completionNotice)?.[1] ?? "";
    const result = JSON.parse(
      resultText.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"),
    ) as { alpha: { file: string; cwd: string }; beta: { file: string; cwd: string } };
    assert.match(completionNotice, /<status>completed<\/status>/u);
    // Typed results from each worker, each naming a different directory under the managed root.
    assert.equal(result.alpha.file, "alpha.txt");
    assert.equal(result.beta.file, "beta.txt");
    const root = await realpath(managedRoot);
    assert.ok(result.alpha.cwd.startsWith(root), result.alpha.cwd);
    assert.ok(result.beta.cwd.startsWith(root), result.beta.cwd);
    assert.notEqual(result.alpha.cwd, result.beta.cwd);
    // Each worktree holds only its own worker's file; the task's checkout holds neither.
    assert.equal((await readFile(join(result.alpha.cwd, "alpha.txt"), "utf8")).trim(), "alpha");
    assert.equal(await exists(join(result.alpha.cwd, "beta.txt")), false);
    assert.equal((await readFile(join(result.beta.cwd, "beta.txt"), "utf8")).trim(), "beta");
    assert.equal(await exists(join(repo, "alpha.txt")), false);
    assert.equal(await exists(join(repo, "beta.txt")), false);
    // Git lists both as worktrees of the repository.
    const listed = await git(repo, "worktree", "list", "--porcelain");
    assert.ok(listed.includes(result.alpha.cwd) && listed.includes(result.beta.cwd), listed);

    // The journal records both actors' worktrees.
    const db = new DatabaseSync(harness.home.env.ORVLET_SESSION_DB_PATH!, { readOnly: true });
    try {
      const rows = db.prepare("select name, worktree_json from dwf_actor where worktree_json is not null order by name").all() as Array<{ name: string; worktree_json: string }>;
      assert.deepEqual(rows.map((row) => row.name), ["alpha", "beta"]);
      const journaled = rows.map((row) => JSON.parse(row.worktree_json) as { path: string; branch: string; baseCommit: string });
      assert.deepEqual(journaled.map((entry) => entry.path).sort(), [result.alpha.cwd, result.beta.cwd].sort());
      assert.ok(journaled.every((entry) => entry.branch.length > 0 && entry.baseCommit.length > 0));
    } finally {
      db.close();
    }
  } finally {
    await harness.close();
  }
});

test("a resumed actor reuses its journaled worktree, and gets a new one if it was removed", async () => {
  const journal = new InMemoryJournalStore();
  journal.createRun({ runId: "run", status: "running" } as never);
  const actor = { siteId: "alpha", ordinal: 1 };
  const created: string[] = [];
  const dir = join(process.env.TMPDIR ?? "/tmp", `orvlet-actor-wt-${process.pid}-${Date.now()}`);
  const port = createDynamicWorkflowActorWorktreePort(
    {
      async createWorktree(input) {
        const path = `${dir}-${created.length + 1}`;
        await exec("mkdir", ["-p", path]);
        created.push(`${input.label}:${path}`);
        return { worktreePath: path, branch: `orvlet/${input.label}-${created.length}`, baseCommit: "c0ffee" };
      },
    },
    "ses_parent",
  );
  const deps = { journal, actorWorktrees: port };
  try {
    journal.putActor({ runId: "run", ...actor, name: "alpha", persona: { name: "alpha", isolation: "worktree" } });
    const first = await resolveActorWorktree({ actor, deps, persona: { name: "alpha", isolation: "worktree" }, runId: "run" });
    assert.deepEqual(journal.getActor("run", "alpha", 1)?.worktree, first, "journaled before the runtime exists");
    assert.equal(journal.getActor("run", "alpha", 1)?.name, "alpha", "the rest of the record is kept");
    // Resume: the journaled worktree still exists and is reused.
    assert.deepEqual(await resolveActorWorktree({ actor, deps, persona: { name: "alpha", isolation: "worktree" }, runId: "run" }), first);
    assert.equal(created.length, 1);
    // The directory was removed: a new worktree is created and journaled.
    await rm(first.path, { recursive: true, force: true });
    const second = await resolveActorWorktree({ actor, deps, persona: { name: "alpha", isolation: "worktree" }, runId: "run" });
    assert.notEqual(second.path, first.path);
    assert.deepEqual(journal.getActor("run", "alpha", 1)?.worktree, second);
    assert.equal(created.length, 2);
    // Without a Host port the actor fails instead of running in the task's checkout.
    await assert.rejects(
      resolveActorWorktree({ actor, deps: { journal }, persona: { isolation: "worktree" }, runId: "run" }),
      /needs the Orvlet desktop Host/u,
    );
  } finally {
    for (const entry of created) await rm(entry.split(":").slice(1).join(":"), { recursive: true, force: true });
  }
});
