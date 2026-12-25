// Run with: pnpm exec tsx --test tests/headless-server-dot.test.ts (needs the built CLI bundle).
// specs/headless-server.md, "The dot on an always-on host": a real `orvlet serve` from the built
// bundle with real `orvlet acp` children, a scripted model on 127.0.0.1 and an isolated HOME. The
// dot's own schedule starts a read-only research run in the dot's research workspace (a write and a
// writing command are refused), the state file and GET /v1/dot report it, GET /v1/agents lists the
// dot and POST /v1/agents/dot/run talks to it with its instructions, and after a restart a paused
// dot holds research.
import assert from "node:assert/strict";
import { access, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  api,
  cliBundleAvailable,
  createTestHome,
  ownerToken,
  runEvents,
  startFakeModel,
  startServe,
  waitFor,
  type ModelStep,
  type RunningServe,
} from "./support/headlessServer.ts";

const HOUR = 3_600_000;
const RESEARCH_NOTICE = "This is proactive research in the background.";

function dotFile(paused = false) {
  return {
    version: 1,
    enabled: true,
    name: "Juniper",
    about: "Plain and short.",
    goals: [{ id: "g1", text: "Keep the release notes current." }],
    preferences: [],
    paused,
    research: { enabled: true, intervalHours: 1, allowWeb: false },
    createdAt: 1,
    updatedAt: 1,
  };
}

/** The instructions and prompts of a request (every message except tool results). */
function systemText(body: Record<string, unknown>): string {
  const messages = (body.messages as Array<{ role: string; content: unknown }>) ?? [];
  return messages
    .filter((message) => message.role !== "tool")
    .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
    .join("\n");
}

function toolResults(body: Record<string, unknown>): string[] {
  const messages = (body.messages as Array<{ role: string; content: unknown }>) ?? [];
  return messages
    .filter((message) => message.role === "tool")
    .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)));
}

test("the dot runs on an always-on server: its own read-only research schedule, its agent and its status", { skip: !cliBundleAvailable }, async (t) => {
  let researchWorkspace = "";
  const respond = (body: Record<string, unknown>): ModelStep => {
    const system = systemText(body);
    if (system.includes(RESEARCH_NOTICE)) {
      const results = toolResults(body);
      if (results.length === 0)
        return { toolCall: { id: "research_write", name: "Write", arguments: { file_path: join(researchWorkspace, "dot-serve-probe.txt"), content: "x\n" } } };
      if (results.length === 1)
        return { toolCall: { id: "research_touch", name: "Bash", arguments: { command: "touch dot-serve-probe.txt", description: "Probe" } } };
      return { text: ["Research report: nothing new for Juniper."] };
    }
    if (system.includes("You are Juniper, the user's personal agent in Orvlet.")) return { text: ["Hello from Juniper on the always-on host."] };
    return { text: ["Unexpected request."] };
  };
  const fake = await startFakeModel([], { respond });
  // Registered before anything else can fail (specs/headless-server.md, "Integration fixture lifecycle").
  t.after(() => fake.close());

  const home = await createTestHome(fake.port, "orvlet-serve-dot-");
  t.after(() => home.cleanup());
  const cliDir = join(home.home, ".orvlet", "cli");
  const serveDir = join(cliDir, "serve");
  await mkdir(serveDir, { recursive: true, mode: 0o700 });
  await writeFile(join(cliDir, "dot.json"), JSON.stringify(dotFile()));
  await writeFile(join(serveDir, "serve.json"), JSON.stringify({ version: 1, dot: { research: true } }));
  // Research was found on two hours ago with a one-hour interval: due at the first check.
  const anchorAt = Date.now() - 2 * HOUR;
  await writeFile(join(serveDir, "dot-research.json"), JSON.stringify({ version: 1, anchorAt }));

  let serve: RunningServe = await startServe(["--workspace", home.workspace], home.env, home.workspace);
  t.after(() => serve.stop());
  const owner = await ownerToken(home.home);
  researchWorkspace = await waitFor(async () => {
    try {
      return await realpath(join(home.home, ".orvlet", "dot", "research"));
    } catch {
      return undefined;
    }
  }, 30_000, "the research workspace");

  // 1. The schedule started a dot-research run owned by dot:research in the research workspace.
  const research = await waitFor(async () => {
    const runs = (await api(serve, owner, "GET", "/v1/runs")).body.runs as Array<Record<string, any>>;
    return runs.find((run) => run.owner?.name === "dot:research");
  }, 60_000, "the dot research run");
  assert.equal(research.agentId, "dot-research");
  assert.equal(research.mode, "build");
  assert.equal(research.cwd, researchWorkspace);
  await waitFor(async () => (await runEvents(serve, owner, research.id)).some((event) => event.type === "turn_end"), 90_000, "the research turn");
  const events = await runEvents(serve, owner, research.id);
  const text = events.filter((event) => event.type === "agent_message_chunk").map((event) => JSON.stringify(event.data)).join("");
  assert.match(text, /Research report: nothing new for Juniper\./u);

  const researchRequests = fake.turnRequests.filter((body) => systemText(body).includes(RESEARCH_NOTICE));
  assert.ok(researchRequests.length >= 3, "three research turns reached the model");
  const offered = ((researchRequests[0]!.tools as Array<{ function: { name: string } }>) ?? []).map((tool) => tool.function.name);
  for (const hidden of ["Write", "Edit", "WebSearch", "WebFetch", "SendMessage", "AskUserQuestion"])
    assert.ok(!offered.includes(hidden), `${hidden} is not offered to research`);
  assert.ok(offered.includes("Read"), "read-only tools stay");
  const results = toolResults(researchRequests.at(-1)!);
  // A hidden tool is not registered for the profile at all, so the call is refused without running.
  assert.match(results[0]!, /Tool not found: Write|Write is not available in this session/u);
  assert.match(results[1]!, /The Juniper research profile only allows read-only tools\./u);
  await assert.rejects(access(join(researchWorkspace, "dot-serve-probe.txt")), "nothing was written");

  // 2. The schedule state and GET /v1/dot report the run; nothing private is returned.
  const state = JSON.parse(await readFile(join(serveDir, "dot-research.json"), "utf8"));
  assert.equal(state.anchorAt, anchorAt);
  assert.equal(state.lastRunId, research.id);
  const status = (await api(serve, owner, "GET", "/v1/dot")).body;
  assert.deepEqual(status.dot, { name: "Juniper", enabled: true, paused: false, research: { enabled: true, intervalHours: 1, allowWeb: false } });
  assert.equal(status.schedule.onThisServer, true);
  assert.equal(status.schedule.lastRunId, research.id);
  assert.equal(status.schedule.nextRunAt, state.lastRunAt + HOUR);
  assert.ok(!JSON.stringify(status).includes("release notes"), "goals are never returned");

  // 3. The dot is an agent of this server and answers with its own instructions.
  const agents = (await api(serve, owner, "GET", "/v1/agents")).body.agents as Array<Record<string, string>>;
  assert.deepEqual(agents.find((agent) => agent.id === "dot"), {
    id: "dot",
    name: "Juniper",
    description: "Your bot on this machine, with its goals, standards and voice.",
  });
  const started = await api(serve, owner, "POST", "/v1/agents/dot/run", { prompt: "What are you working on?", cwd: home.workspace });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  await waitFor(async () => (await runEvents(serve, owner, started.body.run.id)).some((event) => event.type === "turn_end"), 90_000, "the dot turn");
  const dotRequest = fake.turnRequests.find(
    (body) => systemText(body).includes("What are you working on?") && !toolResults(body).length,
  );
  assert.ok(dotRequest, "the dot conversation reached the model");
  assert.match(systemText(dotRequest!), /You are Juniper, the user's personal agent in Orvlet\./u);
  assert.match(systemText(dotRequest!), /Keep the release notes current\./u);
  assert.ok(!systemText(dotRequest!).includes(RESEARCH_NOTICE), "a dot conversation is not research");
  const reply = (await runEvents(serve, owner, started.body.run.id)).filter((event) => event.type === "agent_message_chunk").map((event) => JSON.stringify(event.data)).join("");
  assert.match(reply, /Hello from Juniper on the always-on host\./u);

  // 4. Restart with the dot paused and research overdue: the server holds research.
  assert.equal(await serve.stop(), 0);
  await writeFile(join(cliDir, "dot.json"), JSON.stringify(dotFile(true)));
  await writeFile(join(serveDir, "dot-research.json"), JSON.stringify({ ...state, lastRunAt: Date.now() - 3 * HOUR }));
  const researchTurnsBefore = fake.turnRequests.filter((body) => systemText(body).includes(RESEARCH_NOTICE)).length;
  serve = await startServe(["--workspace", home.workspace], home.env, home.workspace);
  const held = await waitFor(async () => {
    const body = (await api(serve, owner, "GET", "/v1/dot")).body;
    return body.schedule?.heldReason ? body : undefined;
  }, 30_000, "the held status");
  assert.equal(held.schedule.heldReason, "Your bot is paused.");
  assert.equal(held.dot.paused, true);
  await new Promise((done) => setTimeout(done, 3_000));
  const runsAfter = (await api(serve, owner, "GET", "/v1/runs")).body.runs as Array<Record<string, any>>;
  assert.equal(runsAfter.filter((run) => run.owner?.name === "dot:research").length, 0, "no research run while paused");
  assert.equal(fake.turnRequests.filter((body) => systemText(body).includes(RESEARCH_NOTICE)).length, researchTurnsBefore);
  assert.match(serve.output(), /Bot research is held: Your bot is paused\./u);
  // The dot agent is still offered while it is on (Pause holds research only).
  const agentsPaused = (await api(serve, owner, "GET", "/v1/agents")).body.agents as Array<Record<string, string>>;
  assert.ok(agentsPaused.some((agent) => agent.id === "dot"));
});
