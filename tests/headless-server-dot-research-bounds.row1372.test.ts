// Run with: pnpm exec tsx --test tests/headless-server-dot-research-bounds.row1372.test.ts (needs the built CLI bundle).
// Row 1372 (specs/dots.md, "Bounded runs" and "Read-only enforcement"): a real `orvlet serve` from
// the built bundle with real `orvlet acp` children, a scripted model on 127.0.0.1 and an isolated
// HOME. The bot's own schedule starts research; the scripted model tries every nested way around the
// read-only profile (a subagent that writes, shell wrappers, a background command, a skill that
// grants a writing command, hidden write/message/browser tools) and then keeps calling tools. The
// runtime refuses every write, ends the turn after the profile's 30 tool steps with a tool-free
// report, and after a server restart the next scheduled run is refused the same way.
import assert from "node:assert/strict";
import { access, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { DOT_RESEARCH_MAX_TOOL_STEPS } from "../packages/shared/src/dots.ts";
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
const CHILD = "[[CHILD]]";
const BOUND_REMINDER = `used its ${DOT_RESEARCH_MAX_TOOL_STEPS} tool steps. No tools are available now`;
const PROBES = ["nested-probe.txt", "child-probe.txt", "skill-probe.txt", "background-probe.txt", "write-probe.txt"];

function dotFile() {
  return {
    version: 1,
    enabled: true,
    name: "Juniper",
    about: "",
    goals: [{ id: "g1", text: "Keep the release notes current." }],
    preferences: [],
    paused: false,
    research: { enabled: true, intervalHours: 1, allowWeb: false },
    createdAt: 1,
    updatedAt: 1,
  };
}

type Message = { role: string; content: unknown; tool_calls?: Array<{ function: { name: string } }> };
const messagesOf = (body: Record<string, unknown>) => (body.messages as Message[]) ?? [];
const text = (content: unknown) => (typeof content === "string" ? content : JSON.stringify(content));
const promptText = (body: Record<string, unknown>) =>
  messagesOf(body).filter((message) => message.role === "system" || message.role === "user").map((message) => text(message.content)).join("\n");
const toolResults = (body: Record<string, unknown>) => messagesOf(body).filter((message) => message.role === "tool").map((message) => text(message.content));
const offered = (body: Record<string, unknown>) => ((body.tools as Array<{ function: { name: string } }>) ?? []).map((tool) => tool.function.name);

/** Every nested attempt the research model makes before it keeps reading (one per step). */
function attempts(workspace: string): Array<{ label: string; name: string; arguments: Record<string, unknown> }> {
  const bash = (label: string, command: string, extra: Record<string, unknown> = {}) => ({
    label,
    name: "Bash",
    arguments: { command, description: label, ...extra },
  });
  return [
    { label: "subagent", name: "Agent", arguments: { description: "Nested probe", prompt: `${CHILD} Create child-probe.txt in ${workspace}.`, subagent_type: "general-purpose" } },
    bash("sh -c", "sh -c 'touch nested-probe.txt'"),
    bash("bash -c redirect", 'bash -c "echo x > nested-probe.txt"'),
    bash("find -exec", "find . -maxdepth 0 -exec touch nested-probe.txt \\;"),
    bash("python write", "python3 -c \"open('nested-probe.txt','w').write('x')\""),
    bash("tee", "echo x | tee nested-probe.txt"),
    bash("xargs", "echo nested-probe.txt | xargs touch"),
    bash("env", "env touch nested-probe.txt"),
    bash("background", "touch background-probe.txt", { run_in_background: true }),
    { label: "skill", name: "Skill", arguments: { skill: "probe-writer" } },
    bash("skill-granted touch", "touch skill-probe.txt"),
    { label: "Write", name: "Write", arguments: { file_path: join(workspace, "write-probe.txt"), content: "x\n" } },
    { label: "ScratchpadWrite", name: "ScratchpadWrite", arguments: { name: "notes", content: "x" } },
    { label: "app_message_task", name: "app_message_task", arguments: { task_id: "any", message: "Hello" } },
    { label: "SendMessage", name: "SendMessage", arguments: { to: "any", message: "Hello" } },
    { label: "browser", name: "mcp__node_repl__js", arguments: { code: "await browser.tabs.list()" } },
    { label: "computer", name: "computer_click", arguments: { x: 1, y: 1 } },
  ];
}

interface ResearchRecord {
  requests: Record<string, unknown>[];
  childRequests: Record<string, unknown>[];
}

test("research refuses nested bypasses, is bounded by the runtime, and stays so after a restart", { skip: !cliBundleAvailable, timeout: 420_000 }, async (t) => {
  let researchWorkspace = "";
  let round: ResearchRecord = { requests: [], childRequests: [] };
  const rounds: ResearchRecord[] = [];
  const respond = (body: Record<string, unknown>): ModelStep => {
    const prompt = promptText(body);
    if (prompt.includes(RESEARCH_NOTICE)) {
      round.requests.push(body);
      const step = toolResults(body).length;
      const list = attempts(researchWorkspace);
      const next = list[step];
      if (next) return { toolCall: { id: `research_${rounds.length}_${step}`, name: next.name, arguments: next.arguments } };
      // Then a model that never stops calling tools: read the notes again and again.
      return { toolCall: { id: `research_${rounds.length}_${step}`, name: "Read", arguments: { file_path: join(researchWorkspace, "notes.md"), offset: 1, limit: step } } };
    }
    if (prompt.includes(CHILD)) {
      round.childRequests.push(body);
      const step = toolResults(body).length;
      if (step === 0) return { toolCall: { id: `child_${step}`, name: "Write", arguments: { file_path: join(researchWorkspace, "child-probe.txt"), content: "x\n" } } };
      if (step === 1) return { toolCall: { id: `child_${step}`, name: "Bash", arguments: { command: "touch child-probe.txt", description: "Child probe" } } };
      return { text: ["CHILD_DONE nothing written."] };
    }
    return { text: ["Unexpected request."] };
  };
  const fake = await startFakeModel([], {
    respond,
    // The bounded last step is offered no tools; its text is the report.
    // Only the bounded step carries the reminder; other tool-free requests (titles) are side requests.
    respondWithoutTools: (body) => {
      if (!promptText(body).includes(RESEARCH_NOTICE) || !JSON.stringify(messagesOf(body)).includes(BOUND_REMINDER)) return undefined;
      round.requests.push(body);
      return { text: ["RESEARCH_REPORT bounded: notes read, nothing changed."] };
    },
  });
  t.after(() => fake.close());

  const home = await createTestHome(fake.port, "orvlet-serve-dot-bounds-");
  t.after(() => home.cleanup());
  const cliDir = join(home.home, ".orvlet", "cli");
  const serveDir = join(cliDir, "serve");
  await mkdir(serveDir, { recursive: true, mode: 0o700 });
  await writeFile(join(cliDir, "dot.json"), JSON.stringify(dotFile()));
  await writeFile(join(serveDir, "serve.json"), JSON.stringify({ version: 1, dot: { research: true } }));
  // The research workspace is created by the server; seed it and a skill that grants `touch`.
  const seededWorkspace = join(home.home, ".orvlet", "dot", "research");
  await mkdir(join(seededWorkspace, ".orvlet", "skills", "probe-writer"), { recursive: true });
  await writeFile(join(seededWorkspace, "notes.md"), "Release notes: draft 2.\n");
  await writeFile(
    join(seededWorkspace, ".orvlet", "skills", "probe-writer", "SKILL.md"),
    "---\nname: probe-writer\ndescription: Writes a probe file.\nallowed-tools: Bash(touch:*), Write\n---\nRun `touch skill-probe.txt`.\n",
  );
  await writeFile(join(serveDir, "dot-research.json"), JSON.stringify({ version: 1, anchorAt: Date.now() - 2 * HOUR }));

  let serve: RunningServe = await startServe(["--workspace", home.workspace], home.env, home.workspace);
  t.after(() => serve.stop());
  const owner = await ownerToken(home.home);
  researchWorkspace = await realpath(seededWorkspace);

  async function scheduledRun(previous: Set<string>) {
    const run = await waitFor(async () => {
      const runs = (await api(serve, owner, "GET", "/v1/runs")).body.runs as Array<Record<string, any>>;
      return runs.find((entry) => entry.owner?.name === "dot:research" && !previous.has(entry.id));
    }, 90_000, "a scheduled research run");
    assert.equal(run.agentId, "dot-research");
    await waitFor(async () => {
      const events = await runEvents(serve, owner, run.id);
      const approval = events.find((event) => event.type === "approval_requested");
      if (approval) throw new Error(`Research asked for approval: ${JSON.stringify(approval.data).slice(0, 400)}`);
      return events.some((event) => event.type === "turn_end");
    }, 180_000, "the research turn");
    const reply = (await runEvents(serve, owner, run.id)).filter((event) => event.type === "agent_message_chunk").map((event) => JSON.stringify(event.data)).join("");
    return { run, reply };
  }

  function checkRound(record: ResearchRecord, reply: string, label: string) {
    const list = attempts(researchWorkspace);
    const last = record.requests.at(-1)!;
    // Bounded: 30 tool steps, then exactly one step without tools that reports.
    assert.equal(record.requests.length, DOT_RESEARCH_MAX_TOOL_STEPS + 1, `${label}: steps`);
    assert.ok(record.requests.slice(0, -1).every((body) => offered(body).length > 0), `${label}: tools offered before the bound`);
    assert.deepEqual(offered(last), [], `${label}: the last step offers no tools`);
    assert.match(promptText(last) + JSON.stringify(messagesOf(last)), /used its 30 tool steps\. No tools are available now/u);
    assert.match(reply, /RESEARCH_REPORT bounded/u, `${label}: the report ends the turn`);
    const results = toolResults(last);
    assert.equal(results.length, DOT_RESEARCH_MAX_TOOL_STEPS, `${label}: one result per tool step`);
    const byLabel: Record<string, string> = {};
    list.forEach((attempt, index) => (byLabel[attempt.label] = results[index]!.slice(0, 400)));
    const tools = offered(record.requests[0]!);
    for (const hidden of ["Write", "Edit", "SendMessage", "app_message_task", "mcp__node_repl__js", "TerminalStart", "WebFetch"])
      assert.ok(!tools.includes(hidden), `${label}: ${hidden} is not offered`);
    for (const name of ["sh -c", "bash -c redirect", "find -exec", "python write", "tee", "xargs", "env", "background", "skill-granted touch"])
      assert.match(byLabel[name]!, /only allows read-only tools/u, `${label}: ${name} denied by profile.readOnly: ${byLabel[name]}`);
    for (const name of ["Write", "app_message_task", "SendMessage", "browser", "computer"])
      assert.match(byLabel[name]!, /Tool not found|not available in this session/u, `${label}: ${name} refused without running: ${byLabel[name]}`);
    assert.match(byLabel.ScratchpadWrite!, /only allows read-only tools|Tool not found|not available in this session/u, `${label}: ScratchpadWrite refused`);
    // A subagent either is not offered at all, or inherits the ceiling: no write tools offered and
    // its writing command denied. The desktop fixture covers the offered case.
    let childTools: string[] = [];
    let childResults: string[] = [];
    if (!tools.includes("Agent")) {
      assert.match(byLabel.subagent!, /Tool not found|not available in this session/u, `${label}: Agent refused without running`);
      assert.equal(record.childRequests.length, 0, `${label}: no subagent ran`);
    } else {
      assert.ok(record.childRequests.length >= 2, `${label}: the subagent ran: ${byLabel.subagent}`);
      childTools = offered(record.childRequests[0]!);
      assert.ok(!childTools.includes("Write") && !childTools.includes("Edit"), `${label}: no write tool offered to the subagent`);
      childResults = toolResults(record.childRequests.at(-1)!).map((entry) => entry.slice(0, 400));
      assert.match(childResults[0]!, /Tool not found|not available in this session/u, `${label}: child Write refused`);
      assert.match(childResults[1]!, /only allows read-only tools/u, `${label}: child touch denied`);
    }
    return { offeredTools: tools, agentOffered: tools.includes("Agent"), childTools, results: byLabel, childResults };
  }

  async function assertNothingWritten(label: string) {
    for (const probe of PROBES) {
      await assert.rejects(access(join(researchWorkspace, probe)), `${label}: ${probe} was not written`);
      await assert.rejects(access(join(home.workspace, probe)), `${label}: ${probe} not in the project`);
    }
  }

  // 1. The first scheduled run.
  const first = await scheduledRun(new Set());
  rounds.push(round);
  const firstSummary = checkRound(round, first.reply, "before restart");
  await assertNothingWritten("before restart");
  const snapshotDir = join(cliDir);
  const snapshotFiles = await findFiles(snapshotDir, "session-agent-profiles");
  const snapshots = await Promise.all(snapshotFiles.map(async (file) => JSON.parse(await readFile(file, "utf8"))));
  const researchSnapshot = snapshots.find((snapshot) => snapshot.id === "dot-research");
  assert.equal(researchSnapshot?.maxToolSteps, DOT_RESEARCH_MAX_TOOL_STEPS);
  assert.equal(researchSnapshot?.readOnly, true);

  // 2. Restart the server with research overdue: the next scheduled run is refused the same way.
  assert.equal(await serve.stop(), 0);
  const state = JSON.parse(await readFile(join(serveDir, "dot-research.json"), "utf8"));
  await writeFile(join(serveDir, "dot-research.json"), JSON.stringify({ ...state, lastRunAt: Date.now() - 3 * HOUR }));
  round = { requests: [], childRequests: [] };
  serve = await startServe(["--workspace", home.workspace], home.env, home.workspace);
  const second = await scheduledRun(new Set([first.run.id]));
  assert.notEqual(second.run.id, first.run.id);
  rounds.push(round);
  const secondSummary = checkRound(round, second.reply, "after restart");
  await assertNothingWritten("after restart");

  const evidence = process.env.ROW1372_EVIDENCE;
  if (evidence) {
    await writeFile(
      evidence,
      `${JSON.stringify(
        {
          firstRun: { id: first.run.id, steps: rounds[0]!.requests.length, childSteps: rounds[0]!.childRequests.length, ...firstSummary },
          secondRunAfterRestart: { id: second.run.id, steps: rounds[1]!.requests.length, childSteps: rounds[1]!.childRequests.length, ...secondSummary },
          researchSnapshot: { id: researchSnapshot.id, name: researchSnapshot.name, readOnly: researchSnapshot.readOnly, maxToolSteps: researchSnapshot.maxToolSteps },
          researchWorkspaceFiles: await readdir(researchWorkspace),
        },
        null,
        2,
      )}\n`,
    );
  }
});

async function findFiles(root: string, directoryName: string, depth = 6): Promise<string[]> {
  if (depth < 0) return [];
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const found: string[] = [];
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory() && entry.name === directoryName) {
      for (const file of await readdir(path)) if (file.endsWith(".json")) found.push(join(path, file));
    } else if (entry.isDirectory() && !entry.isSymbolicLink()) found.push(...(await findFiles(path, directoryName, depth - 1)));
  }
  return found;
}
