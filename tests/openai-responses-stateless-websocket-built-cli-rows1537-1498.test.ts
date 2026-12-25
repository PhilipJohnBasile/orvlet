// Ledger rows 1537 and 1498 through the built agent (specs/openai-responses-stateless-reasoning.md,
// specs/openai-responses-websocket.md): the built CLI as the desktop Local Host starts it
// (`orvlet.cjs app-server --stdio --surface desktop`), driven over its real stdio by the v4 test
// Host, against the Responses protocol fixture on 127.0.0.1
// (apps/orvlet-cli/packages/adapters/test/fixtures/responses-websocket-fixture-server.ts). One provider
// on the OpenAI template with Response storage Off; each case runs once over HTTP and once with the
// WebSocket transport:
//   1. a tool round trip: step 1 returns a reasoning item (opaque encrypted content) and a Read call;
//      step 2 carries `store: false` and that item before the call and its output (over the WebSocket:
//      on the same connection, as previous_response_id plus only the tool output);
//   2. the agent process is restarted and the task resumed: the next turn replays the same item, byte
//      for byte, in the same position (over the WebSocket: a new connection with the full input);
//   3. after a model switch the item is not sent; after switching back it is;
//   4. after /compact the item that was summarized is gone, no previous_response_id is invented and
//      nothing is referenced by id.
// The Host answers the agent's credential request in memory, as the desktop Host does.
// Run with: pnpm exec tsx --test tests/openai-responses-stateless-websocket-built-cli-rows1537-1498.test.ts
// Optional: ORVLET_ROWS1537_1498_EVIDENCE (evidence JSON path).
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { agentEnv, CLI, REPO_ROOT, startAgent, type BuiltAgent } from "./fixtures/row1386-built-agent.ts";
import {
  startResponsesWebSocketFixture,
  type FixtureItem,
  type FixtureRequestRecord,
} from "../apps/orvlet-cli/packages/adapters/test/fixtures/responses-websocket-fixture-server.ts";

const PROVIDER_ID = "openai-fixture";
const MODEL_A = "fixture-reasoner-a";
const MODEL_B = "fixture-reasoner-b";
const KEY = `synthetic-${randomUUID()}`;
const SKIP = existsSync(CLI) ? false : "needs the built CLI (node scripts/build-desktop-agent-cli.mjs)";
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function createHome(baseUrl: string, transport: "http" | "websocket") {
  const home = await mkdtemp(join(tmpdir(), `orvlet-rows1537-1498-${transport}-`));
  const workspace = join(home, "project");
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, "README.md"), "Fixture project: the answer is 42.\n");
  const personal = join(home, ".orvlet", "v2", "provider_config.json");
  await writeFile(personal, JSON.stringify({
    schemaVersion: 1,
    config: {
      providerConfigRules: {
        providerRules: [{
          providerId: PROVIDER_ID,
          templateId: "openai",
          providerName: "OpenAI fixture",
          enabled: true,
          config: {
            group: "standard-personal",
            access: { type: "api-key", credentialRef: `provider:${randomUUID()}`, hasApiKey: true },
            api: {
              type: "openai-responses",
              baseUrl,
              requestOptions: { responseStorage: "off", ...(transport === "websocket" ? { responsesTransport: "websocket" } : {}) },
            },
            personalModelIds: [MODEL_A, MODEL_B],
          },
        }],
      },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
      defaultModelSelection: { providerId: PROVIDER_ID, modelId: MODEL_A },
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

const isAgentStep = (record: FixtureRequestRecord) => Array.isArray(record.body.tools) && (record.body.tools as unknown[]).length > 0;
const lastUserText = (items: readonly FixtureItem[]) => {
  const user = [...items].reverse().find((item) => item.role === "user");
  return JSON.stringify(user?.content ?? "");
};

function scriptedModel() {
  let reasoningCount = 0;
  const issued: FixtureItem[] = [];
  return {
    issued,
    reply(record: FixtureRequestRecord) {
      if (!isAgentStep(record)) return { output: [message("Fixture side answer.")] };
      const context = record.context;
      const last = context.at(-1);
      if (last?.type === "function_call_output") return { output: [message(`The README says: ${String(last.output).includes("answer is 42") ? "the answer is 42" : "unknown"}.`)] };
      if (lastUserText(context).includes("ROW1537 READ")) {
        reasoningCount += 1;
        const reasoning: FixtureItem = {
          type: "reasoning",
          id: `rs_fixture_${reasoningCount}_${randomUUID().slice(0, 8)}`,
          summary: [{ type: "summary_text", text: "I should read the README first." }],
          // Opaque to the client: only the server can read it.
          encrypted_content: `gAAAA-fixture-opaque-${randomUUID()}`,
        };
        issued.push(reasoning);
        const call = { type: "function_call", id: `fc_${reasoningCount}`, call_id: `call_read_${reasoningCount}`, name: "Read", arguments: JSON.stringify({ file_path: "README.md" }) };
        return { output: [reasoning, call] };
      }
      return { output: [message(`Answer ${record.body.model}.`)] };
    },
  };
}

function message(text: string): FixtureItem {
  return { type: "message", id: `msg_${randomUUID().slice(0, 8)}`, role: "assistant", content: [{ type: "output_text", text, annotations: [] }] };
}

const reasoningIn = (record: FixtureRequestRecord) =>
  (record.body.input as FixtureItem[]).filter((item) => item.type === "reasoning");
const shape = (record: FixtureRequestRecord) =>
  (record.body.input as FixtureItem[]).map((item) => String(item.type ?? item.role));

async function runCase(transport: "http" | "websocket") {
  const model = scriptedModel();
  const fixture = await startResponsesWebSocketFixture({ apiKey: KEY, reply: (record) => model.reply(record) });
  const home = await createHome(fixture.baseUrl, transport);
  const env = agentEnv(home);
  const evidence: Record<string, unknown> = { transport };
  const answerHost = (agent: BuiltAgent) =>
    agent.host.serverResponders.set("interaction/requestProviderRuntimeHeaders", () => ({ headersApplied: true, requestAuth: { apiKey: KEY } }));
  let agent = startAgent(env, home.workspace);
  answerHost(agent);
  const steps = () => fixture.requests.filter(isAgentStep);
  const turn = async (sessionId: string, text: string, expected: RegExp) => {
    const before = steps().length;
    const ack = await agent.host.command("sendText", sessionId, { text });
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    try {
      await agent.host.waitFor(
        () =>
          steps().length > before &&
          agent.host.rows(sessionId).some((row) => row.kind === "assistantText" && expected.test(String(row.text)) && row.state === "complete") &&
          agent.host.control(sessionId)?.canStop === false,
        120_000,
        `turn "${text}"`,
      );
    } catch (error) {
      throw new Error(`${String(error)}\nrequests: ${JSON.stringify(fixture.requests.map((record) => shape(record))).slice(-3000)}\nstderr: ${agent.stderr().slice(-3000)}`);
    }
    await sleep(300);
    return steps().slice(before);
  };
  const commandCas = async (type: string, sessionId: string, payload: Record<string, unknown>) => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const result = await agent.host.command(type, sessionId, payload, agent.host.casBase(sessionId));
      if (result.status !== "stale") return result;
      await sleep(250);
    }
    throw new Error(`${type} stayed stale`);
  };
  try {
    const created = await agent.host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "default" } });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await agent.host.subscribe(sessionId);

    // 1. The tool round trip.
    const [step1, step2] = await turn(sessionId, "ROW1537 READ the README.md file and tell me what it says.", /the answer is 42/);
    assert.ok(step1 && step2, "two agent steps");
    const issued = model.issued[0]!;
    assert.equal(step1.body.store, false);
    assert.equal(step2.body.store, false);
    if (transport === "websocket") {
      assert.equal(step1.connection, step2.connection, "one connection for the turn");
      assert.ok(step1.connection > 0, "sent over the WebSocket");
      assert.equal(typeof step2.body.previous_response_id, "string", "continued by previous_response_id");
      assert.deepEqual(shape(step2), ["function_call_output"], "only the tool output is sent");
      assert.deepEqual(step2.context.filter((item) => item.type === "reasoning").map((item) => item.encrypted_content), [issued.encrypted_content], "the server's context holds the item");
    } else {
      assert.equal(step1.connection, 0);
      assert.deepEqual(shape(step2).slice(-3), ["reasoning", "function_call", "function_call_output"]);
      const [replayed] = reasoningIn(step2);
      assert.equal(replayed!.id, issued.id);
      assert.equal(replayed!.encrypted_content, issued.encrypted_content);
    }
    evidence.roundTrip = { step1: shape(step1), step2: shape(step2), continued: step2.body.previous_response_id !== undefined, connections: [step1.connection, step2.connection] };

    // 2. Restart and resume.
    evidence.firstExit = await agent.close();
    agent = startAgent(env, home.workspace);
    answerHost(agent);
    const resumed = await agent.host.call("session/resume", { sessionId }, 60_000);
    assert.equal(resumed.error, undefined, JSON.stringify(resumed.error));
    await agent.host.subscribe(sessionId);
    const [afterRestart] = await turn(sessionId, "ROW1537 thanks; answer briefly.", /Answer fixture-reasoner-a/);
    assert.ok(afterRestart);
    assert.equal(afterRestart.body.previous_response_id, undefined, "a new process starts a new chain");
    const replayed = reasoningIn(afterRestart);
    assert.deepEqual(replayed.map((item) => [item.id, item.encrypted_content]), [[issued.id, issued.encrypted_content]], "the item survived the restart byte for byte");
    const order = shape(afterRestart);
    const at = order.indexOf("reasoning");
    assert.deepEqual(order.slice(at, at + 3), ["reasoning", "function_call", "function_call_output"], "in its original position");
    evidence.afterRestart = { input: order, connection: afterRestart.connection };

    // 3. Another model: not sent. Back to the producing model: sent again.
    const toB = await commandCas("switchModelConfig", sessionId, { provider: PROVIDER_ID, model: MODEL_B, thought: "default" });
    assert.equal(toB.status, "accepted", JSON.stringify(toB));
    const [onB] = await turn(sessionId, "ROW1537 one more, briefly.", /Answer fixture-reasoner-b/);
    assert.equal(onB!.body.model, MODEL_B);
    assert.deepEqual(reasoningIn(onB!), [], "another model is never sent the item");
    assert.ok(!JSON.stringify(onB!.body).includes(String(issued.encrypted_content)));
    const toA = await commandCas("switchModelConfig", sessionId, { provider: PROVIDER_ID, model: MODEL_A, thought: "default" });
    assert.equal(toA.status, "accepted", JSON.stringify(toA));
    const [backOnA] = await turn(sessionId, "ROW1537 and once more, briefly.", /Answer fixture-reasoner-a/);
    assert.deepEqual(reasoningIn(backOnA!).map((item) => item.encrypted_content), [issued.encrypted_content]);
    evidence.modelSwitch = { onB: shape(onB!), backOnA: shape(backOnA!) };

    // 4. /compact: the summarized item is gone afterwards; nothing invented.
    const before = fixture.requests.length;
    const compacted = await commandCas("compact", sessionId, {});
    assert.ok(["accepted", "applied"].includes(String(compacted.status)), JSON.stringify(compacted));
    await agent.host.waitFor(() => fixture.requests.length > before && agent.host.control(sessionId)?.canStop === false, 120_000, "the compaction summary");
    await sleep(1_000);
    const [afterCompact] = await turn(sessionId, "ROW1537 after compaction, briefly.", /Answer fixture-reasoner-a/);
    assert.equal(afterCompact!.body.previous_response_id, undefined, "no response id is invented after compaction");
    assert.ok(!JSON.stringify(afterCompact!.body).includes(String(issued.id)), "the summarized item is neither replayed nor referenced");
    assert.ok(!JSON.stringify(afterCompact!.body).includes("item_reference"));
    evidence.compaction = { status: compacted.status, requests: fixture.requests.length - before, afterCompact: shape(afterCompact!) };

    for (const record of fixture.requests) {
      assert.equal(record.authorization, `Bearer ${KEY}`, "the key from the Host on every request");
      assert.equal(record.body.store, false, "Response storage Off on every request, side requests included");
      if (transport === "websocket") assert.ok(record.connection > 0, "nothing fell back to HTTP");
    }
    evidence.connections = fixture.connections();
    evidence.requests = fixture.requests.map((record) => ({ connection: record.connection, model: record.body.model, agentStep: isAgentStep(record), input: shape(record), previousResponseId: record.body.previous_response_id ?? null }));
  } finally {
    evidence.exit = await agent.close().catch((error: unknown) => String(error));
    await fixture.close();
    await home.cleanup();
  }
  assert.ok(!JSON.stringify(evidence).includes(KEY));
  return evidence;
}

test("rows 1537 and 1498 through the built agent: stateless reasoning over HTTP and over the Responses WebSocket", { skip: SKIP, timeout: 900_000 }, async () => {
  const evidence: Record<string, unknown> = {
    rows: [1537, 1498],
    cli: CLI,
    cliSHA256: createHash("sha256").update(await readFile(CLI)).digest("hex"),
    startedAt: new Date().toISOString(),
    note: "Protocol fixture on 127.0.0.1 with documented Responses shapes; no live provider.",
  };
  evidence.http = await runCase("http");
  evidence.websocket = await runCase("websocket");
  evidence.finishedAt = new Date().toISOString();
  const target = process.env.ORVLET_ROWS1537_1498_EVIDENCE;
  if (target) {
    await mkdir(resolve(target, ".."), { recursive: true });
    await writeFile(target, `${JSON.stringify(evidence, null, 2)}\n`);
  }
});
