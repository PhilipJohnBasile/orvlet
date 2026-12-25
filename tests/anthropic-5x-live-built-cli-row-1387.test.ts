// Ledger row 1387 live gate through the built agent (specs/anthropic-5x-compatibility.md
// "Verification"): the built CLI as the desktop Local Host starts it
// (`orvlet.cjs app-server --stdio --surface desktop`), driven over its real stdio by the v4 test
// Host, runs real turns with Claude Sonnet 5.5 on the Anthropic template (https://api.anthropic.com/v1)
// and every request must be accepted:
//   1. turns with adaptive thinking and the binding controls (`drop_block`);
//   2. an unchanged-history turn that replays the earlier thinking, which the API must keep (no
//      `thinking_dropped` in `input_transformations`);
//   3. a changed history: manual /compact sends the conversation to be summarized without the tool
//      list, so every earlier thinking block now follows a different prefix; Orvlet passes the
//      blocks back under `drop_block` and the API must report dropping them (`thinking_dropped`,
//      `prefix_binding_mismatch`) instead of answering 400; the next turn after the compaction is
//      accepted too;
//   4. the no-thinking level (`between_tools`).
// The built agent has no product path that sends a forced tool choice (only the model adapter's
// callers do; tests/anthropic-5x-live-row-1387.test.ts covers that): every request here must carry
// neither tool_choice any/tool nor thinking enabled/disabled.
//
// The Host answers the agent's credential request with the key, in memory, as the desktop Host does
// from its credential store; the key is never written to disk. The agent reaches the API through its
// own proxy and custom-CA settings and tests/support/anthropicRecordingProxy.ts, which records a
// credential-free summary of each request and response and forwards it unchanged.
//
// Skipped unless ORVLET_LIVE_ANTHROPIC_API_KEY (live, owner only) or ORVLET_ROW1387_REHEARSAL=1
// (offline rehearsal against tests/support/anthropic5xFakeServer.ts; never live credit) is set, and
// the built CLI exists (node scripts/build-desktop-agent-cli.mjs). Optional:
// ORVLET_LIVE_ANTHROPIC_MODEL (default claude-sonnet-5-5), ORVLET_ROW1387_CLI_EVIDENCE (evidence path).
// Run with: pnpm exec tsx --test tests/anthropic-5x-live-built-cli-row-1387.test.ts
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agentEnv, CLI, REPO_ROOT, startAgent } from "./fixtures/row1386-built-agent.ts";
import { startFakeAnthropic5xServer } from "./support/anthropic5xFakeServer.ts";
import { startRecordingProxy, type ProxyRecord } from "./support/anthropicRecordingProxy.ts";

const LIVE_KEY = process.env.ORVLET_LIVE_ANTHROPIC_API_KEY?.trim() ?? "";
const REHEARSAL = !LIVE_KEY && process.env.ORVLET_ROW1387_REHEARSAL === "1";
const MODE = LIVE_KEY ? "live" : "rehearsal";
const MODEL_ID = process.env.ORVLET_LIVE_ANTHROPIC_MODEL?.trim() || "claude-sonnet-5-5";
const PROVIDER_ID = "anthropic-row1387";
const EVIDENCE_PATH =
  process.env.ORVLET_ROW1387_CLI_EVIDENCE?.trim() || join(tmpdir(), `orvlet-row1387-built-cli-${MODE}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
const SKIP = !LIVE_KEY && !REHEARSAL
  ? "set ORVLET_LIVE_ANTHROPIC_API_KEY (live) or ORVLET_ROW1387_REHEARSAL=1 (offline rehearsal)"
  : existsSync(CLI) ? false : "needs the built CLI (node scripts/build-desktop-agent-cli.mjs)";

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const isStep = (record: ProxyRecord) => record.path.split("?")[0]!.endsWith("/messages") && record.stream && record.toolNames.length > 0;
const prefixDrops = (record: ProxyRecord | undefined) =>
  (record?.inputTransformations ?? []).filter((entry) => entry.type === "thinking_dropped" && entry.reason === "prefix_binding_mismatch");

/** Isolated home with one provider on the Anthropic template and the model under test as default. */
async function createHome() {
  const home = await mkdtemp(join(tmpdir(), "orvlet-row1387-cli-"));
  const workspace = join(home, "project");
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  const personal = join(home, ".orvlet", "v2", "provider_config.json");
  await writeFile(personal, JSON.stringify({
    schemaVersion: 1,
    config: {
      providerConfigRules: {
        providerRules: [{
          providerId: PROVIDER_ID,
          templateId: "anthropic",
          providerName: "Anthropic (row 1387)",
          enabled: true,
          // A saved key as the desktop app stores it: only a reference in the file, the key itself in
          // the Host's credential store. The test Host answers interaction/requestProviderRuntimeHeaders
          // with it, in memory.
          config: { group: "standard-personal", access: { type: "api-key", credentialRef: `provider:${randomUUID()}`, hasApiKey: true }, api: { type: "anthropic-messages", baseUrl: "https://api.anthropic.com/v1" }, personalModelIds: [MODEL_ID] },
        }],
      },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
      defaultModelSelection: { providerId: PROVIDER_ID, modelId: MODEL_ID },
    },
  }));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    ORVLET_DATA_BASE_DIR: home,
    ORVLET_STORAGE_DIR: join(home, ".orvlet"),
    ORVLET_SESSION_DB_PATH: join(home, ".orvlet", "sessions.db"),
    ORVLET_BUILTIN_PROVIDER_CONFIG_FILE: join(REPO_ROOT, "config", "provider", "orvlet-builtin.json"),
    ORVLET_PERSONAL_PROVIDER_CONFIG_FILE: personal,
  };
  return { home, workspace, env, cleanup: () => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) };
}

test("row 1387 through the built agent: adaptive turns, unchanged replay kept, edited history dropped by the API, no-thinking level", { skip: SKIP, timeout: 900_000 }, async (t) => {
  const fake = REHEARSAL ? await startFakeAnthropic5xServer() : undefined;
  t.after(() => fake?.close());
  const proxy = await startRecordingProxy({ upstream: fake ? fake.origin : "https://api.anthropic.com" });
  t.after(() => proxy.close());
  const home = await createHome();
  t.after(() => home.cleanup());
  const env = { ...agentEnv(home), ORVLET_HTTP_PROXY: proxy.url, ORVLET_AGENT_CA_CERT: proxy.caFile };
  const evidence: Record<string, unknown> = {
    row: 1387,
    mode: MODE,
    note: MODE === "live"
      ? "The built agent sent these requests to https://api.anthropic.com (through the local recording proxy)."
      : "Rehearsal: the recording proxy forwarded to the local fake server; no live acceptance credit.",
    model: MODEL_ID,
    cli: CLI,
    cliSHA256: createHash("sha256").update(await readFile(CLI)).digest("hex"),
    startedAt: new Date().toISOString(),
  };

  const agent = startAgent(env, home.workspace);
  let credentialRequests = 0;
  agent.host.serverResponders.set("interaction/requestProviderRuntimeHeaders", () => {
    credentialRequests += 1;
    return { headersApplied: true, requestAuth: { apiKey: LIVE_KEY || "rehearsal-key-for-the-fake-server" } };
  });
  t.after(async () => {
    await agent.close().catch(() => undefined);
  });

  const steps = () => proxy.records.filter(isStep);
  const commandCas = async (type: string, sessionId: string, payload: Record<string, unknown>) => {
    await agent.host.waitFor(() => agent.host.casBase(sessionId).baseLogEpoch.length > 0, 30_000, "a conversation snapshot");
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const result = await agent.host.command(type, sessionId, payload, agent.host.casBase(sessionId));
      if (result.status !== "stale") return result;
      await sleep(250);
    }
    throw new Error(`${type} stayed stale`);
  };
  const turns: Record<string, unknown> = {};
  const turn = async (name: string, sessionId: string, text: string): Promise<ProxyRecord[]> => {
    const before = steps().length;
    const ack = await agent.host.command("sendText", sessionId, { text });
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    try {
      await agent.host.waitFor(
        () => steps().length > before && proxy.inFlight() === 0 && agent.host.control(sessionId)?.canStop === false,
        300_000,
        `turn ${name}`,
      );
    } catch (error) {
      throw new Error(`${String(error)}\nrecords: ${JSON.stringify(proxy.records).slice(-4000)}\nrefused: ${JSON.stringify(proxy.refused)}\nstderr: ${agent.stderr().slice(-3000)}`);
    }
    await sleep(500);
    const sent = steps().slice(before);
    const answer = agent.host.rows(sessionId).filter((row) => row.kind === "assistantText").at(-1);
    turns[name] = { prompt: text, steps: sent.length, answer: typeof answer?.text === "string" ? answer.text.slice(0, 200) : null };
    return sent;
  };

  try {
    const created = await agent.host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "default" } });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await agent.host.subscribe(sessionId);

    // 1. Adaptive thinking with the binding controls.
    const [a] = await turn("A", sessionId, "How many positive divisors does 360 have? Work it out, then answer with only the number. Do not use any tools.");
    assert.equal(a?.status, 200, a?.error ?? "expected HTTP 200");
    assert.equal((a!.thinking as { type?: string } | undefined)?.type, "adaptive");
    assert.deepEqual((a!.thinking as { block_binding?: unknown }).block_binding, { prefix_mismatch_behavior: "drop_block" });
    assert.match(a!.betas, /thinking-binding-controls-2026-08-01/);
    assert.ok(Array.isArray(a!.inputTransformations), "the API reports input_transformations under the binding-controls beta");
    assert.ok(a!.replyBlocks.some((type) => type === "thinking" || type === "redacted_thinking"),
      "inconclusive: the first reply carried no thinking block to replay; rerun (adaptive thinking may skip an easy question)");

    // 2. Unchanged history: the replayed thinking is valid and kept.
    const [b] = await turn("B", sessionId, "Now double that number. Answer with only the number. Do not use any tools.");
    assert.equal(b?.status, 200, b?.error ?? "expected HTTP 200");
    assert.ok(b!.thinkingPaths.length >= 1, "the unchanged history replays the earlier thinking");
    assert.ok(Array.isArray(b!.inputTransformations), "input_transformations reported");
    assert.deepEqual(prefixDrops(b), [], "the API kept the replayed thinking: Orvlet's history before it is unchanged");

    // 3. Changed history: the /compact summary request carries the conversation without the tools,
    // so the prefix before every earlier thinking block changed. (Orvlet keeps mode switches and
    // other reminders append-only, so those never invalidate thinking; spec "Per-turn reminders".)
    const recordsBeforeCompact = proxy.records.length;
    const compacted = await commandCas("compact", sessionId, {});
    assert.ok(["accepted", "applied"].includes(String(compacted.status)), JSON.stringify(compacted));
    await agent.host.waitFor(
      () => proxy.records.length > recordsBeforeCompact && proxy.inFlight() === 0 && agent.host.control(sessionId)?.canStop === false,
      300_000,
      "the compaction summary",
    );
    await sleep(1_000);
    const summary = proxy.records.slice(recordsBeforeCompact).find((record) => record.path.split("?")[0]!.endsWith("/messages") && record.thinkingPaths.length > 0);
    turns.compact = { status: compacted.status, requests: proxy.records.length - recordsBeforeCompact };
    assert.ok(summary, `the compaction request replays the earlier thinking: ${JSON.stringify(proxy.records.slice(recordsBeforeCompact))}`);
    assert.equal(summary.status, 200, summary.error ?? "expected HTTP 200");
    assert.ok(summary.toolsDigest !== b!.toolsDigest || summary.systemDigest !== b!.systemDigest, "the prefix before the replayed thinking changed (tools or system)");
    assert.match(summary.betas, /thinking-binding-controls-2026-08-01/);
    assert.deepEqual((summary.thinking as { block_binding?: unknown } | undefined)?.block_binding, { prefix_mismatch_behavior: "drop_block" });
    const dropped = prefixDrops(summary);
    assert.ok(dropped.length >= 1, `the API reported dropping the stale thinking (input_transformations: ${JSON.stringify(summary.inputTransformations)})`);
    for (const entry of dropped) assert.ok(summary.thinkingPaths.includes(String(entry.path)), `a dropped path names a block Orvlet sent: ${String(entry.path)}`);
    const [c] = await turn("C", sessionId, "What is 7 times 8? Answer with only the number. Do not use any tools.");
    assert.equal(c?.status, 200, c?.error ?? "expected HTTP 200");
    assert.notEqual(c!.messageDigests[0], b!.messageDigests[0], "after the compaction the history starts with the summary");

    // 4. No up-front thinking.
    const switched = await commandCas("switchModelConfig", sessionId, { provider: PROVIDER_ID, model: MODEL_ID, thought: "disabled" });
    assert.equal(switched.status, "accepted", JSON.stringify(switched));
    const [d] = await turn("D", sessionId, "What is the capital of France? One word. Do not use any tools.");
    assert.equal(d?.status, 200, d?.error ?? "expected HTTP 200");
    assert.deepEqual(d!.thinking, { type: "between_tools" });
    assert.doesNotMatch(d!.betas, /thinking-binding-controls/);

    // Whole run: every model request accepted, no forbidden shape, the key from the Host, API only.
    const messages = proxy.records.filter((record) => record.path.split("?")[0]!.endsWith("/messages"));
    for (const record of messages) {
      assert.ok(record.status >= 200 && record.status < 300, `${record.path} ${record.status}: ${record.error ?? ""}`);
      assert.ok(!["any", "tool"].includes(String((record.toolChoice as { type?: string } | undefined)?.type)), "no forced tool choice");
      assert.ok(!["enabled", "disabled"].includes(String((record.thinking as { type?: string } | undefined)?.type)), "no thinking enabled/disabled");
      assert.equal(record.credentialHeaderSent, true);
    }
    assert.ok(credentialRequests > 0, "the agent asked the Host for the credential");
    assert.deepEqual(proxy.refused, [], "the agent contacted no host other than api.anthropic.com");
    evidence.turns = turns;
    evidence.modelSwitch = switched.status;
  } finally {
    evidence.finishedAt = new Date().toISOString();
    evidence.credentialRequests = credentialRequests;
    evidence.refusedHosts = proxy.refused;
    evidence.requests = proxy.records;
    evidence.agentExit = await agent.close().catch((error: unknown) => String(error));
    const text = JSON.stringify(evidence, null, 2);
    if (LIVE_KEY) assert.ok(!text.includes(LIVE_KEY), "the API key never reaches the evidence file");
    await writeFile(EVIDENCE_PATH, `${text}\n`, { mode: 0o600 });
    process.stdout.write(`row 1387 built-agent ${MODE} evidence: ${EVIDENCE_PATH}\n`);
  }
});
