import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { otherAgentCacheHitRate, otherAgentCacheSavingsUsd, priceOtherAgentUsage } from "../src/other-agent-usage.js";
import { otherAgentLocations, scanOtherAgentUsage } from "../src/other-agent-usage-node.js";

const lines = (...rows: unknown[]) => `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-other-agents-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const claude = join(root, "custom-claude");
  await mkdir(join(claude, "projects", "proj"), { recursive: true });
  await writeFile(join(claude, "projects", "proj", "s1.jsonl"), lines(
    { type: "user", message: { role: "user", content: "never read" } },
    { type: "assistant", timestamp: "2026-11-01T10:00:00Z", requestId: "r1", message: { id: "m1", model: "claude-test-1", usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 400, cache_creation_input_tokens: 200 } } },
    { type: "assistant", timestamp: "2026-11-01T10:00:01Z", requestId: "r1", message: { id: "m1", model: "claude-test-1", usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 400, cache_creation_input_tokens: 200 } } },
    { type: "assistant", timestamp: "2026-11-01T11:00:00Z", requestId: "r2", message: { id: "m2", model: "<synthetic>", usage: { input_tokens: 0, output_tokens: 0 } } },
    { type: "assistant", timestamp: "2026-11-02T11:00:00Z", requestId: "r3", message: { id: "m3", model: "claude-test-1", usage: { input_tokens: 10, output_tokens: 5 } } },
  ));
  const codex = join(root, "codex-home");
  await mkdir(join(codex, "sessions", "2026", "11", "01"), { recursive: true });
  await writeFile(join(codex, "sessions", "2026", "11", "01", "rollout-a.jsonl"), lines(
    { type: "turn_context", payload: { model: "codex-test-a" } },
    { type: "event_msg", timestamp: "2026-11-01T09:00:00Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 300, output_tokens: 100 } } } },
    { type: "event_msg", timestamp: "2026-11-01T09:00:05Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 300, output_tokens: 100 } } } },
    { type: "turn_context", payload: { model: "codex-test-b" } },
    { type: "event_msg", timestamp: "2026-11-01T09:10:00Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 1800, cached_input_tokens: 500, output_tokens: 160 } } } },
  ));
  const pi = join(root, "pi-agent");
  await mkdir(join(pi, "sessions", "--proj--"), { recursive: true });
  await writeFile(join(pi, "sessions", "--proj--", "s.jsonl"), lines(
    { type: "message", timestamp: "2026-11-01T08:00:00Z", message: { role: "assistant", model: "pi-test", provider: "local", usage: { input: 50, output: 20, cacheRead: 10, cacheWrite: 5, cost: { total: 0.25 } } } },
  ));
  const xdg = join(root, "xdg");
  await mkdir(join(xdg, "opencode"), { recursive: true });
  const database = new DatabaseSync(join(xdg, "opencode", "opencode.db"));
  database.exec("create table message (id text primary key, session_id text, time_created integer, time_updated integer, data text)");
  const put = database.prepare("insert into message values (?, 's', ?, ?, ?)");
  put.run("a", Date.parse("2026-11-01T07:00:00Z"), 0, JSON.stringify({ role: "assistant", modelID: "oc-test", providerID: "oc", cost: 0.5, tokens: { input: 70, output: 30, reasoning: 5, cache: { read: 20, write: 10 } } }));
  put.run("b", Date.parse("2026-11-01T07:01:00Z"), 0, JSON.stringify({ role: "user", modelID: "oc-test", tokens: { input: 1, output: 1 } }));
  database.close();
  const env = { CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex, PI_CODING_AGENT_DIR: pi, XDG_DATA_HOME: xdg } as NodeJS.ProcessEnv;
  return { root, env };
}

test("reads Claude Code, Codex, Pi and OpenCode histories from their own home variables, read-only (row 3117)", async (t) => {
  const { root, env } = await fixture(t);
  assert.equal(otherAgentLocations(env, root)["claude-code"], env.CLAUDE_CONFIG_DIR);
  const result = await scanOtherAgentUsage({ env, home: join(root, "nobody") });
  assert.deepEqual(result.sources.map((source) => [source.agent, source.found]), [["claude-code", true], ["codex", true], ["opencode", true], ["pi", true]]);
  const by = (modelId: string) => result.usage.find((row) => row.modelId === modelId)!;
  // Claude: the duplicated streamed line counts once; the synthetic model is ignored; input includes cache tokens.
  assert.deepEqual([by("claude-test-1").requestCount, by("claude-test-1").inputTokens, by("claude-test-1").outputTokens, by("claude-test-1").cacheReadTokens, by("claude-test-1").cacheWriteTokens], [2, 100 + 400 + 200 + 10, 55, 400, 200]);
  assert.equal(result.usage.some((row) => row.modelId.startsWith("<")), false);
  // Codex: deltas of the cumulative totals, attributed to the model of the turn; a repeated total adds nothing.
  assert.deepEqual([by("codex-test-a").inputTokens, by("codex-test-a").cacheReadTokens, by("codex-test-a").outputTokens], [1000, 300, 100]);
  assert.deepEqual([by("codex-test-b").inputTokens, by("codex-test-b").cacheReadTokens, by("codex-test-b").outputTokens], [800, 200, 60]);
  // Pi and OpenCode carry their own cost; OpenCode counts assistant messages only.
  assert.deepEqual([by("pi-test").inputTokens, by("pi-test").reportedCostUsd, by("pi-test").providerId], [65, 0.25, "local"]);
  assert.deepEqual([by("oc-test").requestCount, by("oc-test").inputTokens, by("oc-test").outputTokens, by("oc-test").reportedCostUsd], [1, 100, 35, 0.5]);
  // Nothing of the home folder named in HOME-less defaults was read: only the four fixture folders appear.
  assert.ok(result.sources.every((source) => source.location.startsWith(root)));
});

test("a time window skips older usage; a missing agent is reported, not an error", async (t) => {
  const { root, env } = await fixture(t);
  const windowed = await scanOtherAgentUsage({ env, home: join(root, "nobody"), sinceMs: Date.parse("2026-11-02T00:00:00Z") });
  assert.deepEqual(windowed.usage.map((row) => row.modelId), ["claude-test-1"], "only the 2026-11-02 Claude message remains (older files are skipped by their modification time only when stale, entries by timestamp)");
  assert.equal(windowed.usage[0]!.inputTokens, 10);
  const none = await scanOtherAgentUsage({ env: {}, home: join(root, "empty-home") });
  assert.ok(none.sources.every((source) => !source.found && source.problem === undefined));
  assert.deepEqual(none.usage, []);
});

test("pricing: the agent's recorded cost wins, then the user's price; otherwise unpriced", () => {
  const rows = priceOtherAgentUsage(
    [
      { agent: "pi", modelId: "a", requestCount: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, reportedCostUsd: 0.25 },
      { agent: "codex", modelId: "b", requestCount: 1, inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      { agent: "codex", modelId: "c", requestCount: 1, inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ],
    (row) => (row.modelId === "b" ? 2 : undefined),
  );
  assert.deepEqual(rows.map((row) => [row.costSource, row.costUsd]), [["reported", 0.25], ["estimated", 2], ["none", undefined]]);
});

test("cache hit rate and cache savings are per model and never invented (row 3117)", () => {
  assert.equal(otherAgentCacheHitRate({ inputTokens: 0, cacheReadTokens: 0 }), undefined);
  assert.equal(otherAgentCacheHitRate({ inputTokens: 100, cacheReadTokens: 0 }), undefined);
  assert.equal(otherAgentCacheHitRate({ inputTokens: 1000, cacheReadTokens: 250 }), 0.25);
  assert.equal(otherAgentCacheHitRate({ inputTokens: 10, cacheReadTokens: 20 }), 1);
  const price = { inputPerMillion: 10, cachedInputPerMillion: 1, cacheWritePerMillion: 12, outputPerMillion: 30 };
  // 1M input of which 800k cached, 1M output: actual = 200k*10 + 800k*1 + 1M*30 = 2 + 0.8 + 30 = 32.8.
  // Without the cache the same input bills at 10: 10 + 30 = 40, so the cache read saved 7.2.
  const saved = otherAgentCacheSavingsUsd({ inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 800_000, cacheWriteTokens: 0 }, price);
  assert.ok(Math.abs((saved ?? 0) - 7.2) < 1e-9);
  assert.equal(otherAgentCacheSavingsUsd({ inputTokens: 10, outputTokens: 0, cacheReadTokens: 5, cacheWriteTokens: 0 }, undefined), undefined);
  assert.equal(otherAgentCacheSavingsUsd({ inputTokens: 10, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, price), undefined);
});
