// specs/orvlet-brain-mcp.md: the built stdio server over a real MCP client: tools list, writes persist across a server
// restart, scars need evidence and stay unverified, a corrupt file is never overwritten. Run after
// `node scripts/build-brain-mcp.mjs` (the test builds it).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

execFileSync(process.execPath, ["scripts/build-brain-mcp.mjs"], { stdio: "ignore" });

async function withServer<T>(
  file: string,
  cwd: string,
  run: (call: (name: string, args?: Record<string, unknown>) => Promise<{ text: string; isError: boolean; data?: Record<string, unknown> }>, client: Client) => Promise<T>,
  options: { ownerAuthority?: boolean; args?: string[]; env?: Record<string, string> } = {},
): Promise<T> {
  const client = new Client({ name: "test", version: "1" }, { capabilities: {} });
  const extraArgs = [...(options.args ?? []), ...(options.ownerAuthority ? ["--owner-authority"] : [])];
  const env: Record<string, string> = { ...(process.env as Record<string, string>), ORVLET_BRAIN_FILE: file, ...options.env };
  if (!options.ownerAuthority && options.env?.ORVLET_BRAIN_OWNER_AUTHORITY === undefined) {
    delete env.ORVLET_BRAIN_OWNER_AUTHORITY;
  }
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(process.cwd(), "scripts/brain-mcp/dist/server.mjs"), ...extraArgs], cwd, env }));
  try {
    return await run(async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      const data = (result.structuredContent as { result?: Record<string, unknown> } | undefined)?.result;
      return { text: (result.content as { text: string }[]).map((part) => part.text).join("\n"), isError: result.isError === true, data };
    }, client);
  } finally {
    await client.close();
  }
}

test("writes persist across a server restart and the handoff continues from the last checkpoint", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-brain-"));
  try {
    const file = join(dir, "brain.json");
    await withServer(file, dir, async (call, client) => {
      const tools = (await client.listTools()).tools;
      assert.equal(tools.length, 28);
      assert.equal(tools.find((tool) => tool.name === "brain_project_brief")?.annotations?.readOnlyHint, true);
      assert.equal(tools.find((tool) => tool.name === "brain_task_remember")?.annotations?.readOnlyHint, false);
      assert.equal((await call("brain_session_start", { goal: "Ship nesting" })).isError, false);
      await call("brain_task_remember", { title: "Write the UI", priority: "high" });
      await call("brain_decision_record", { title: "Use drag", rationale: "matches the sidebar" });
      assert.equal((await call("brain_session_checkpoint", { summary: "UI half done", next_steps: ["Finish drag"] })).isError, false);
    });
    await withServer(file, dir, async (call) => {
      const resume = (await call("brain_session_resume")).text;
      assert.match(resume, /SESSION Ship nesting \(active, 1 checkpoints\) \[unverified\]/u);
      assert.match(resume, /LAST CHECKPOINT 1: UI half done/u);
      assert.match(resume, /- Finish drag/u);
      assert.match(resume, /Write the UI/u);
      assert.match(resume, /ACTIVE DECISIONS\n- Use drag: matches the sidebar \[unverified\]/u);
    });
    const raw = await readFile(file, "utf8");
    assert.ok(JSON.parse(raw).graph.nodes.every((node: { verified: boolean; writer: string }) => node.verified === false && node.writer === "model"), "every node is an unverified model write");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a scar needs evidence, is recalled for a similar task and stays unverified; bad input is an error result", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-brain-"));
  try {
    await withServer(join(dir, "brain.json"), dir, async (call) => {
      const refused = await call("brain_scar_record", { mistake: "Wrong workspace", lesson: "Use --filter", triggers: ["run tests"], evidence: [] });
      assert.equal(refused.isError, true);
      assert.match(refused.text, /evidence/u);
      const ok = await call("brain_scar_record", { mistake: "Ran pnpm test at the root and hit the wrong workspace", cause: "package has its own script", lesson: "Run pnpm --filter <package> test", triggers: ["run tests"], evidence: [{ kind: "tool_failure", ref: "Bash exit 1" }] });
      assert.equal(ok.isError, false);
      const recall = await call("brain_scar_recall", { task: "please run tests for the parser" });
      assert.match(recall.text, /Re-check each/u);
      assert.match(recall.text, /recorded by the agent, unverified/u);
      assert.match((await call("brain_scar_recall", { task: "write a poem" })).text, /No earlier mistakes/u);
      assert.equal((await call("brain_task_status", { task: "nope", status: "done" })).isError, true);
      assert.equal((await call("brain_task_remember", {})).isError, true);
      assert.equal((await call("brain_nothing")).isError, true);
      const project = (await call("brain_project_brief")).text.match(/\(([^)]+)\)/u)?.[1] ?? "";
      const bundle = await call("brain_evidence_bundle", { subject: project, query: "tests" });
      assert.equal(bundle.isError, false);
      assert.match(bundle.text, /policy: subject and current verified blockers/u);
      assert.equal((await call("brain_evidence_bundle", { subject: "nope" })).isError, true);
      const readiness = await call("brain_readiness", { subject: project, revision: "b".repeat(40) });
      assert.match(readiness.text, /NOT READY .*no complete verified ingestion receipt.*no verified successful run/u);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a corrupt brain file is left untouched and writes are refused", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-brain-"));
  try {
    const file = join(dir, "brain.json");
    await writeFile(file, "{not json");
    await withServer(file, dir, async (call) => {
      const result = await call("brain_task_remember", { title: "x" });
      assert.equal(result.isError, true);
      assert.match(result.text, /not a valid brain snapshot/u);
    });
    assert.equal(await readFile(file, "utf8"), "{not json");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("restore points, time travel, audited forgetting and a tamper-evident audit log", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-brain-"));
  try {
    const file = join(dir, "brain.json");
    await withServer(file, dir, async (call) => {
      await call("brain_task_remember", { title: "Early task" });
      const point = await call("brain_restore_point", { label: "before the second task" });
      assert.match(point.text, /Restore point restore:1:/u);
      const second = (await call("brain_task_remember", { title: "Late task" })).text.match(/\((task:[0-9a-f]+)\)/u)?.[1] ?? "";
      const past = await call("brain_as_of", { time: new Date(Date.now() + 60_000).toISOString() });
      assert.match(past.text, /AS OF .*\n.*Early task/su);
      assert.doesNotMatch(past.text, /Late task/u);
      assert.match((await call("brain_as_of", { time: "2020-01-01T00:00:00.000Z" })).text, /No restore point was made at or before/u);
      assert.equal((await call("brain_as_of", { time: "yesterday" })).isError, true);
      const forgotten = await call("brain_forget", { id: second, reason: "not needed" });
      assert.match(forgotten.text, /Forgot task:/u);
      assert.doesNotMatch((await call("brain_project_brief")).text, /Late task/u);
      assert.match((await call("brain_audit_verify")).text, /intact \(\d+ entries\)/u);
      const recent = (await call("brain_audit_recent", { limit: 3 })).text;
      assert.match(recent, /model brain_restore_point/u);
      assert.match(recent, /model forget task:/u);
    });
    const raw = JSON.parse(await readFile(file, "utf8"));
    assert.equal(raw.version, 2);
    assert.equal(raw.restorePoints.length, 1);
    raw.audit[0].action = "something_else";
    await writeFile(file, JSON.stringify(raw));
    await withServer(file, dir, async (call) => {
      const refused = await call("brain_task_remember", { title: "After tampering" });
      assert.equal(refused.isError, true);
      assert.match(refused.text, /audit log .* is not intact \(entry 1/u);
      assert.match((await call("brain_audit_verify")).text, /broken at entry 1/u);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("souls: publish, mount and evaluate; a model's bare pass of an evidence-required criterion is unknown", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-brain-"));
  try {
    await withServer(join(dir, "brain.json"), dir, async (call) => {
      const canon = { passThreshold: 0.8, modules: [{ id: "review", criteria: [{ id: "tests-pass", weight: 3, required: true, evidenceRequired: true }, { id: "small-diff", weight: 1 }] }] };
      assert.match((await call("brain_soul_publish", { soul: "code-review", version: "1.0.0", canon })).text, /Published code-review 1\.0\.0/u);
      assert.match((await call("brain_soul_publish", { soul: "code-review", version: "1.0.0", canon })).text, /already published/u);
      assert.equal((await call("brain_soul_publish", { soul: "code-review", version: "1.0.0", canon: { ...canon, passThreshold: 0.5 } })).isError, true);
      assert.match((await call("brain_soul_mount", { soul: "code-review" })).text, /Mounted code-review \(latest\)/u);
      const task = (await call("brain_task_remember", { title: "Nest tasks" })).text.match(/\((task:[0-9a-f]+)\)/u)?.[1] ?? "";
      const claim = (await call("brain_scar_record", { mistake: "m", lesson: "l l l", triggers: ["x"], evidence: [{ kind: "tool_failure", ref: "r" }] })).text;
      assert.match(claim, /Recorded scar/u);
      const evaluation = await call("brain_soul_evaluate", { subject: task, results: [{ criterion: "tests-pass", status: "pass", notes: "all green" }, { criterion: "small-diff", status: "pass" }] });
      assert.match(evaluation.text, /^INCOMPLETE \(score 0\.25\)/u);
      assert.match(evaluation.text, /tests-pass: asked pass, counted as unknown \(verified_evidence_missing\)/u);
      assert.equal((await call("brain_soul_evaluate", { subject: task, results: [{ criterion: "nope", status: "pass" }] })).isError, true);
    }, { ownerAuthority: true });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("judgment packs: listed without loading, loaded and mounted on demand", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-brain-"));
  try {
    await withServer(join(dir, "brain.json"), dir, async (call) => {
      const listing = (await call("brain_pack_list")).text;
      assert.match(listing, /core@1\.0\.0 \[not loaded\]/u);
      assert.match(listing, /security@1\.0\.0 \[not loaded\]/u);
      assert.match((await call("brain_pack_load", { pack: "security" })).text, /Loaded security@1\.0\.0 and mounted it on the project/u);
      assert.match((await call("brain_pack_load", { pack: "security" })).text, /Already loaded security@1\.0\.0/u);
      assert.match((await call("brain_pack_list")).text, /security@1\.0\.0 \[loaded\]/u);
      assert.match((await call("brain_pack_list")).text, /core@1\.0\.0 \[not loaded\]/u);
      assert.equal((await call("brain_pack_load", { pack: "poetry" })).isError, true);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("workspace snapshots: take, change the workspace, diff files and symbols; a cut snapshot is never 'no change'", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-brain-ws-"));
  const brain = await mkdtemp(join(tmpdir(), "orvlet-brain-file-"));
  try {
    await writeFile(join(dir, "a.ts"), "export function one(a: number) { return a; }\n");
    await writeFile(join(dir, "b.ts"), "export function two() { return 2; }\n");
    await withServer(join(brain, "brain.json"), dir, async (call) => {
      assert.equal((await call("brain_workspace_diff")).isError, true, "needs two snapshots");
      assert.match((await call("brain_workspace_snapshot")).text, /: 2 files \(typescript:2\), 0 test files\. The listing is complete\./u);
      assert.match((await call("brain_workspace_snapshot")).text, /complete/u);
      assert.match((await call("brain_workspace_diff")).text, /^NO CHANGE \(both snapshots complete\)\./u);
      await writeFile(join(dir, "a.ts"), "export function one(a: number, b: number) { return a + b; }\nexport function three() {}\n");
      await writeFile(join(dir, "b.ts"), "export function two() { return 22; }\n");
      await writeFile(join(dir, "c.py"), "def run():\n  pass\n");
      await new Promise((resolve) => setTimeout(resolve, 5));
      await call("brain_workspace_snapshot");
      const diff = (await call("brain_workspace_diff")).text;
      assert.match(diff, /1 added, 0 removed, 2 changed files; 1 with symbol changes, 1 body-only/u);
      assert.match(diff, /ADDED: c\.py/u);
      assert.match(diff, /SYMBOLS a\.ts: \+function:three -- signature:function:one/u);
      assert.match(diff, /BODY ONLY: b\.ts/u);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(brain, { recursive: true, force: true });
  }
});

test("soul version comparison, retention report, session overrides, and checkpoint drift handoff via MCP", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-brain-ws2-"));
  const brain = await mkdtemp(join(tmpdir(), "orvlet-brain-file2-"));
  try {
    await writeFile(join(dir, "app.ts"), "export function run(x: number) { return x; }\n");
    await withServer(join(brain, "brain.json"), dir, async (call) => {
      const c1 = { passThreshold: 0.8, modules: [{ id: "m", principles: ["p1"], criteria: [{ id: "c1", weight: 2, required: true }, { id: "c2", weight: 1 }] }] };
      const c2 = { passThreshold: 0.9, modules: [{ id: "m", principles: ["p1", "p2"], criteria: [{ id: "c1", weight: 3, required: true }, { id: "c3", weight: 1 }] }] };
      await call("brain_soul_publish", { soul: "std", version: "1.0.0", canon: c1 });
      await call("brain_soul_publish", { soul: "std", version: "2.0.0", canon: c2 });
      const cmp = await call("brain_soul_compare_versions", { from: "std@1.0.0", to: "std@2.0.0" });
      assert.equal(cmp.isError, false);
      assert.match(cmp.text, /std@1\.0\.0 -> std@2\.0\.0/u);

      const session = await call("brain_session_start", { goal: "Verify drift and soul overrides" });
      assert.equal(session.isError, false);
      await call("brain_session_checkpoint", { summary: "Checkpoint at v1", next_steps: ["Continue"] });
      await writeFile(join(dir, "app.ts"), "export function run(x: number, y: number) { return x + y; }\nexport function extra() {}\n");
      const resumed = await call("brain_session_resume");
      assert.match(resumed.text, /RESUME ACTION: must_inspect_changed_state/u);
      assert.match(resumed.text, /SYMBOLS app\.ts: \+function:extra -- signature:function:run/u);

      await call("brain_soul_mount", { soul: "std", version: "1.0.0" });
      const task = (await call("brain_task_remember", { title: "Eval subject" })).text.match(/\((task:[0-9a-f]+)\)/u)?.[1] ?? "";
      const e1 = await call("brain_soul_evaluate", { subject: task, results: [{ criterion: "c1", status: "pass" }, { criterion: "c2", status: "pass" }] });
      const e2 = await call("brain_soul_evaluate", { subject: task, results: [{ criterion: "c1", status: "pass" }, { criterion: "c2", status: "fail" }] });
      assert.match(e1.text, /^PASSED/u);
      assert.match(e2.text, /^WARNING/u);
      const e1Id = String(e1.data?.id ?? "");
      const e2Id = String(e2.data?.id ?? "");
      const retentionFail = await call("brain_soul_retention_report", { baseline: e1Id, candidate: e2Id, minimum_retention: 0.95 });
      assert.equal(retentionFail.isError, false);
      assert.match(retentionFail.text, /^FAILED retention=/u);
      const retentionPass = await call("brain_soul_retention_report", { baseline: [e1Id], candidate: [e1Id], minimum_retention: 0.95 });
      assert.match(retentionPass.text, /^PASSED retention=1\.000/u);

      const overrideEval = await call("brain_soul_evaluate", { subject: task, session_overrides: [{ soul: "std", version: "2.0.0" }], results: [{ criterion: "c1", status: "pass" }, { criterion: "c3", status: "pass" }] });
      assert.match(overrideEval.text, /^PASSED/u);
      const mismatched = await call("brain_soul_retention_report", { baseline: e1Id, candidate: String(overrideEval.data?.id ?? "") });
      assert.match(mismatched.text, /^INCOMPARABLE/u);
    }, { ownerAuthority: true });
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(brain, { recursive: true, force: true });
  }
});

test("owner-only canon authority refuses unprivileged publish/mount by default and allows explicit owner mode", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-brain-auth-"));
  try {
    const file = join(dir, "brain.json");
    const canon = { passThreshold: 0.85, modules: [{ id: "m", criteria: [{ id: "c1", weight: 1, required: true }] }] };
    // Default unprivileged model-facing server refuses publish and mount without mutating the graph
    await withServer(file, dir, async (call) => {
      const pubRefused = await call("brain_soul_publish", { soul: "policy", version: "1.0.0", canon });
      assert.equal(pubRefused.isError, true);
      assert.match(pubRefused.text, /owner-authority mode/u);
      const mountRefused = await call("brain_soul_mount", { soul: "policy" });
      assert.equal(mountRefused.isError, true);
      assert.match(mountRefused.text, /owner-authority mode/u);
      const verified = await call("brain_audit_verify");
      assert.match(verified.text, /intact \(2 entries\)/u);
    });
    const afterRefusal = JSON.parse(await readFile(file, "utf8")) as { graph: { nodes: { kind: string }[] }; audit: { action: string }[] };
    assert.equal(afterRefusal.graph.nodes.some((n) => n.kind === "Soul" || n.kind === "SoulVersion"), false, "no soul node created while unprivileged");
    assert.deepEqual(afterRefusal.audit.map((a) => a.action), ["owner_authority_refused", "owner_authority_refused"]);

    // Explicit ORVLET_BRAIN_OWNER_AUTHORITY=1 allows publish and mount
    await withServer(file, dir, async (call) => {
      const pubOk = await call("brain_soul_publish", { soul: "policy", version: "1.0.0", canon });
      assert.equal(pubOk.isError, false);
      assert.match(pubOk.text, /Published policy 1\.0\.0/u);
      const mountOk = await call("brain_soul_mount", { soul: "policy", version: "1.0.0" });
      assert.equal(mountOk.isError, false);
      assert.match(mountOk.text, /Mounted policy@1\.0\.0/u);
    }, { env: { ORVLET_BRAIN_OWNER_AUTHORITY: "1" } });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("two concurrent Brain MCP processes sharing one file serialize writes with zero lost nodes and an intact audit chain", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-brain-conc-"));
  try {
    const file = join(dir, "brain.json");
    // Seed a stale lockfile pointing at a guaranteed-dead PID on this host to verify stale-lock recovery too
    const { hostname } = await import("node:os");
    await writeFile(`${file}.lock`, JSON.stringify({ pid: 99999999, host: hostname(), token: "dead-lock", createdAt: Date.now() - 60_000 }));

    const perWorker = 12;
    const worker = (workerId: string) =>
      withServer(file, dir, async (call) => {
        const ids: string[] = [];
        for (let i = 0; i < perWorker; i += 1) {
          const res = await call("brain_task_remember", { title: `${workerId}-task-${i}` });
          assert.equal(res.isError, false, `${workerId} task ${i} failed: ${res.text}`);
          const id = String(res.data?.id ?? "");
          assert.ok(id.startsWith("task:"), `expected task id, got ${id}`);
          ids.push(id);
        }
        return ids;
      });

    const [idsA, idsB] = await Promise.all([worker("procA"), worker("procB")]);
    assert.equal(idsA.length, perWorker);
    assert.equal(idsB.length, perWorker);

    // Verify every write from both processes survived and the audit chain is one intact linear chain
    await withServer(file, dir, async (call) => {
      const verify = await call("brain_audit_verify");
      assert.equal(verify.isError, false);
      assert.match(verify.text, new RegExp(`intact \\(${perWorker * 2} entries\\)`, "u"));
      const brief = (await call("brain_project_brief")).text;
      assert.match(brief, /procA-task-\d+/u);
      assert.match(brief, /procB-task-\d+/u);
    });

    const raw = JSON.parse(await readFile(file, "utf8")) as { graph: { nodes: { id: string; kind: string }[] }; audit: { seq: number }[] };
    const storedTaskIds = new Set(raw.graph.nodes.filter((n) => n.kind === "Task").map((n) => n.id));
    for (const id of [...idsA, ...idsB]) {
      assert.ok(storedTaskIds.has(id), `lost concurrent write ${id}`);
    }
    assert.equal(storedTaskIds.size, perWorker * 2);
    assert.equal(raw.audit.length, perWorker * 2);
    assert.deepEqual(raw.audit.map((e) => e.seq), Array.from({ length: perWorker * 2 }, (_, idx) => idx + 1));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
