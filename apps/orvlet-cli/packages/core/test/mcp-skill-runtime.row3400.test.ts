import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { SkillPort } from "@orvlet/contracts";
import { readSkillFile, runSkillShellCommand } from "../src/hooks/index.ts";
import { getSkillCatalog } from "../src/runtime/methods/context.ts";
import { skillToolEntry } from "../src/tool/handlers/skill.ts";
import { readSkillMcpDependencyNames } from "../src/tool/skill-mcp-dependencies.ts";
import type { ToolExecutionContext } from "../src/tool/types.ts";

test("Skill selects the exact server namespace and quarantines duplicate slash entries", async () => {
  const metadata = (qualifiedName?: string) => ({ name: "review", qualifiedName, source: "sdk", description: "Review changes." });
  const skills = [metadata(), metadata("alpha:review"), metadata("beta:review")];
  const loads: string[] = [];
  const port = {
    async discoverSkills() { return { skills }; },
    async loadSkill({ name }: { name: string }) {
      loads.push(name);
      return { metadata: metadata(name), content: name, baseDirectory: "", truncated: false };
    },
  } as unknown as SkillPort;
  const ctx = { skillPort: port, workingDirectory: "/repo", abortSignal: new AbortController().signal } as ToolExecutionContext;
  assert.match(String(await skillToolEntry.handler({ skill: "/beta:review" }, ctx)), /beta:review/);
  skills.push(metadata("alpha:review"), metadata("alpha:review"));
  await assert.rejects(async () => skillToolEntry.handler({ skill: "/alpha:review" }, ctx), /Ambiguous/);
  await assert.rejects(async () => skillToolEntry.handler({ skill: "/other:review" }, ctx), /Unknown/);
  assert.deepEqual(loads, ["beta:review"]);
});

test("only an explicit allow reaches the skill command after registered hooks", async () => {
  const input = { skillId: "alpha:review", command: "pwd", args: [], cwd: "/repo" };
  let executions = 0;
  const run = async () => ++executions;
  for (const evaluate of [
    () => ({ decision: "deny" }), () => ({ decision: "maybe" }), () => { throw new Error("hook error"); },
    () => new Promise(() => {}),
  ]) {
    await assert.rejects(runSkillShellCommand(input, [{ id: "policy", evaluate, timeoutMs: 10 }], run));
  }
  assert.equal(executions, 0);
  const order: string[] = [];
  assert.equal(await runSkillShellCommand(input, ["one", "two"].map(id => ({
    id, evaluate: () => { order.push(id); return { decision: "allow" }; },
  })), run), 1);
  assert.deepEqual(order, ["one", "two"]);
});

test("an unwritten FIFO times out without blocking timers and a cancelled Skill sidecar read settles", async t => {
  const root = await mkdtemp(join(tmpdir(), "skill-fifo-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "agents"));
  const fifo = join(root, "agents/orvlet.yaml");
  await promisify(execFile)("mkfifo", [fifo]);
  let ticks = 0;
  const timer = setInterval(() => ticks++, 5);
  try {
    await assert.rejects(readSkillFile(fifo, { timeoutMs: 45 }), { name: "FifoReadTimeoutError" });
    assert.ok(ticks > 0);
    await assert.rejects(readSkillMcpDependencyNames(root, AbortSignal.timeout(50)), { name: "TimeoutError" });
  } finally { clearInterval(timer); }
});

test("getSkillCatalog merges connected MCP server:skill entries and degrades gracefully on MCP failure", async () => {
  const localSkill = {
    name: "review",
    description: "Local review",
    path: "/repo/.orvlet/skills/review/SKILL.md",
    directory: "/repo/.orvlet/skills/review",
    rootPath: "/repo/.orvlet/skills",
    scope: "project" as const,
    source: "project" as const,
    safeToAutoLoad: true,
    frontmatterKeys: [],
  };
  const baseRuntime = {
    ensureContextInitialized: async () => undefined,
    skillLoadOutcome: { skills: [localSkill], diagnostics: [], totalDiscovered: 1 },
    config: { mcp: { enabled: true } },
  };
  const withMcp = {
    ...baseRuntime,
    mcpPort: {
      listSkills: async () => ({
        skills: [
          {
            serverName: "github",
            name: "review-pr",
            description: "Inspect pull request",
            uri: "skill://github/review-pr/SKILL.md",
          },
        ],
        errors: [],
      }),
    },
  };
  const merged = await getSkillCatalog.call(withMcp as never, {} as never);
  assert.equal(merged.skills.length, 2);
  const remote = merged.skills.find((s) => s.qualifiedName === "github:review-pr");
  assert.ok(remote, "MCP skill merged with server:skill qualifiedName");
  assert.equal(remote.source, "remote");
  assert.equal(remote.path, "skill://github/review-pr/SKILL.md");

  const failingMcp = {
    ...baseRuntime,
    mcpPort: {
      listSkills: async () => {
        throw new Error("MCP disconnected");
      },
    },
  };
  const degraded = await getSkillCatalog.call(failingMcp as never, {} as never);
  assert.deepEqual(
    degraded.skills.map((s) => s.name),
    ["review"],
    "MCP discovery errors never block local skill catalog",
  );
});
