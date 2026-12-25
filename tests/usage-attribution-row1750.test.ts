// Run with: pnpm exec tsx --test tests/usage-attribution-row1750.test.ts
// Row 1750 (specs/model-cost-and-budgets.md "Usage attribution"): attribution facts recorded in a real
// agent database (all migrations) are broken down by skill, subagent, plugin, MCP server and loop,
// cost drivers are flagged, and the snapshot that Settings > Usage and /usage read carries them.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { appUsageSnapshotSchema } from "../packages/shared/src/usage-stats.ts";
import { runSqliteSessionMigrations } from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/migration-runner.ts";
import {
  queryAppUsage,
  recordModelUsage,
  recordUsageAttribution,
  upsertToolUsage,
} from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/repositories/usage.ts";
import { buildAppUsageSnapshot } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/usage-stats-builder.ts";
import { formatUsageDashboard } from "../apps/orvlet-cli/packages/cli/src/command-center/handlers/usage.ts";
import { deriveToolAttributions } from "../apps/orvlet-cli/packages/core/src/runtime/methods/usage-attribution.ts";

const DAY = 86_400_000;
const today = Math.floor(Date.now() / DAY) * DAY;

async function fixture(): Promise<DatabaseSync> {
  const db = new DatabaseSync(":memory:");
  runSqliteSessionMigrations(db, ":memory:");
  const session = (id: string, parent: string | null) =>
    db
      .prepare(
        `insert into session (id, project_id, slug, directory, title, version, time_created, time_updated, parent_id)
         values (?, 'p', ?, '/work/app', 't', '1', 1, 1, ?)`,
      )
      .run(id, id, parent);
  session("root", null);
  session("child-a", "root");
  session("child-b", "root");
  session("loop-run-1", null);
  session("loop-run-2", null);
  const model = (id: string, sessionID: string, turnID: string, tokens: number, at: number, extra: Record<string, unknown> = {}) =>
    recordModelUsage(db, {
      id, logicalRequestId: id, sessionID: sessionID as never, turnID: turnID as never, querySource: "main_turn",
      providerId: "local", modelId: "m", status: "completed", startedAt: today + at, inputTokens: tokens, outputTokens: 0,
      ...extra,
    } as never);
  await model("m1", "root", "turn-1", 1_000, 1_000);
  await model("m2", "root", "turn-2", 3_000, 2_000, { reasoningLevel: "max" });
  await model("m3", "child-a", "c1", 400, 3_000, { agent: "explorer" });
  await model("m4", "child-b", "c2", 600, 4_000, { agent: "explorer" });
  await model("m5", "loop-run-1", "l1", 200, 5_000);
  await model("m6", "loop-run-2", "l2", 300, 9_000);

  const attr = (id: string, sessionID: string, turnID: string, kind: string, name: string, at: number, extra = {}) =>
    recordUsageAttribution(db, { id, sessionID: sessionID as never, turnID: turnID as never, kind: kind as never, name, startedAt: today + at, ...extra });
  await attr("a1", "root", "turn-1", "skill", "plugin-x:review", 1_100);
  await attr("a2", "root", "turn-1", "plugin", "plugin-x", 1_100);
  await attr("a3", "root", "turn-2", "skill", "plugin-x:review", 2_100);
  await attr("a3b", "root", "turn-2", "skill", "plugin-x:review", 2_200); // same turn twice: one run
  await attr("a4", "root", "turn-2", "mcp", "github", 2_300);
  await attr("a5", "loop-run-1", "l1", "loop", "auto_nightly", 5_000);
  await attr("a6", "loop-run-2", "l2", "loop", "auto_nightly", 9_000);
  await attr("a7", "root", "turn-1", "always_on", "always-instructions", 1_000, { estimatedTokens: 2_500 });
  await attr("a8", "root", "turn-2", "always_on", "always-instructions", 2_000, { estimatedTokens: 2_500 });
  await upsertToolUsage(db, {
    id: "t-big", sessionID: "root" as never, toolCallID: "t-big", toolName: "WebFetch", status: "completed",
    startedAt: today + 2_400, outputBytes: 250_000,
  });
  await upsertToolUsage(db, {
    id: "t-small", sessionID: "root" as never, toolCallID: "t-small", toolName: "Read", status: "completed",
    startedAt: today + 2_500, outputBytes: 1_000,
  });
  return db;
}

test("usage is attributed to skills, plugins, MCP servers, loops and subagents", async () => {
  const db = await fixture();
  try {
    const result = await queryAppUsage(db, { since: today, until: today + DAY - 1, tzOffsetMs: 0 });
    const a = result.attribution!;
    // The skill ran in turn-1 (1,000 tokens) and turn-2 (3,000); two records in turn-2 are one run.
    assert.deepEqual(a.skills, [{ name: "plugin-x:review", runs: 2, tokens: 4_000, tokensPerRun: 2_000, lastRunAt: today + 2_200 }]);
    assert.deepEqual(a.plugins, [{ name: "plugin-x", runs: 1, tokens: 1_000, tokensPerRun: 1_000, lastRunAt: today + 1_100 }]);
    assert.deepEqual(a.mcpServers, [{ name: "github", runs: 1, tokens: 3_000, tokensPerRun: 3_000, lastRunAt: today + 2_300 }]);
    assert.deepEqual(a.loops, [{ name: "auto_nightly", runs: 2, tokens: 500, tokensPerRun: 250, lastRunAt: today + 9_000 }]);
    // Subagents: two child sessions of one agent, exact tokens.
    assert.deepEqual(a.subagents, [{ name: "explorer", runs: 2, tokens: 1_000, tokensPerRun: 500, lastRunAt: today + 4_000 }]);
    const driver = (kind: string) => a.costDrivers.find((d) => d.kind === kind)!;
    assert.deepEqual(driver("max-effort"), { kind: "max-effort", flagged: true, count: 1, tokens: 3_000, detail: [] });
    assert.deepEqual(driver("always-on-context"), { kind: "always-on-context", flagged: true, count: 2, tokens: 5_000, detail: [] });
    assert.deepEqual(driver("large-tool-results"), { kind: "large-tool-results", flagged: true, count: 1, tokens: 0, detail: ["WebFetch"] });
  } finally {
    db.close();
  }
});

test("the range excludes facts outside it, and a quiet store flags nothing", async () => {
  const db = await fixture();
  try {
    const earlier = await queryAppUsage(db, { since: today - 10 * DAY, until: today - 1, tzOffsetMs: 0 });
    assert.deepEqual(earlier.attribution!.skills, []);
    assert.ok(earlier.attribution!.costDrivers.every((d) => !d.flagged && d.count === 0));
    // Always-on context below 2,000 estimated tokens per turn is not flagged.
    await recordUsageAttribution(db, { id: "small", sessionID: "root" as never, turnID: "turn-9" as never, kind: "always_on", name: "x", startedAt: today + 10, estimatedTokens: 10 });
    const sparse = db.prepare("select count(*) as n from usage_attribution").get() as { n: number };
    assert.equal(sparse.n, 10);
  } finally {
    db.close();
  }
});

test("the snapshot, the schema and the /usage dashboard carry the attribution", async () => {
  const db = await fixture();
  try {
    const until = today + DAY - 1;
    const result = await queryAppUsage(db, { since: today, until, tzOffsetMs: 0 });
    const snapshot = appUsageSnapshotSchema.parse(
      buildAppUsageSnapshot(result, { range: "7d", timeZone: "UTC", tzOffsetMs: 0, generatedAt: until, since: today, until }),
    );
    assert.equal(snapshot.attribution?.skills[0]?.name, "plugin-x:review");
    const text = formatUsageDashboard(snapshot);
    assert.match(text, /By skill\n\s+plugin-x:review\s+2 runs/u);
    assert.match(text, /By scheduled loop\n\s+auto_nightly/u);
    assert.match(text, /By subagent\n\s+explorer/u);
    assert.match(text, /Cost drivers/u);
    assert.match(text, /large-tool-results.*WebFetch/u);
  } finally {
    db.close();
  }
});

test("Skill, plugin-qualified skill and MCP tool calls derive attribution", () => {
  assert.deepEqual(deriveToolAttributions("Skill", { skill: "plugin-x:review" }), [
    { kind: "skill", name: "plugin-x:review" },
    { kind: "plugin", name: "plugin-x" },
  ]);
  assert.deepEqual(deriveToolAttributions("Skill", { skill: "plain" }), [{ kind: "skill", name: "plain" }]);
  assert.deepEqual(deriveToolAttributions("Skill", {}), []);
  assert.deepEqual(deriveToolAttributions("mcp__github__create_issue", {}), [{ kind: "mcp", name: "github" }]);
  assert.deepEqual(deriveToolAttributions("Read", {}), []);
});
