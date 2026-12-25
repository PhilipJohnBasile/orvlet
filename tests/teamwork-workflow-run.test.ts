// Run with: pnpm exec tsx --test tests/teamwork-workflow-run.test.ts
// /teamwork end to end (specs/multi-agent-commands.md, "/teamwork"): the shipped template of the
// `teamwork` skill, adapted only in its goal and check command, runs as a real dynamic workflow
// through the protocol agent (fake desktop Host, scripted model on 127.0.0.1, isolated home). The
// explorer, orchestrator, two parallel workers, the critic, a reviser and the reporter are real
// workflow actors; the workers write real files, the critic's issue goes to the owning worker's
// reviser, and the project's check runs for real and passes before the report.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { startProtocolAgent, type ModelStep } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";

type Body = Record<string, unknown>;
const toolNames = (body: Body) => ((body.tools as Array<{ function?: { name?: string } }>) ?? []).map((tool) => tool.function?.name);
const messages = (body: Body) => (body.messages as Array<{ role: string; content?: unknown }>) ?? [];
const lastMessage = (body: Body) => JSON.stringify(messages(body).at(-1) ?? {});
const firstUser = (body: Body) => JSON.stringify(messages(body).filter((message) => message.role === "user").slice(0, 2));

async function teamworkTemplate(goal: string): Promise<string> {
  const skill = await readFile(
    join(import.meta.dirname, "../apps/orvlet-cli/packages/orvlet-guide-plugin/skills/teamwork/SKILL.md"),
    "utf8",
  );
  const block = /<!-- compile -->\n```ts\n([\s\S]*?)\n```/u.exec(skill)?.[1];
  assert.ok(block, "the skill ships one template");
  // The adaptation the skill asks for: the goal and the project's check.
  return block
    .replace('const GOAL = "Describe the goal here, in the user\'s words.";', `const GOAL = ${JSON.stringify(goal)};`)
    .replace('world.run("npm", ["test"]', 'world.run("node", ["check.js"]');
}

test("/teamwork runs explorer, orchestrator, parallel workers, critic and reporter as real actors until the check passes", { timeout: 180_000 }, async () => {
  const goal = "Create a.txt containing ALPHA and b.txt containing BETA";
  const script = await teamworkTemplate(goal);
  assert.match(script, /world\.run\("node", \["check\.js"\]/u);
  const roles: string[] = [];
  const steps = new Map<string, number>();
  let completionNotice = "";
  let workspace = "";
  const submit = (result: unknown): ModelStep => ({ toolCall: { name: "submit_result", arguments: { result } } });
  const respond = (body: Body): ModelStep => {
    const tools = toolNames(body);
    // The main agent is offered CreateWorkflow; every workflow actor is not. A typed ask offers
    // submit_result; an untyped one (reviser, reporter) ends with plain text.
    if (!tools.includes("CreateWorkflow")) {
      const task = firstUser(body);
      const role = task.includes("List the files that matter")
        ? "explorer"
        : task.includes("Split this goal into")
          ? "orchestrator"
          : task.includes("Your sub-task: ALPHA")
            ? "worker-alpha"
            : task.includes("Your sub-task: BETA")
              ? "worker-beta"
              : task.includes("say whether they meet the goal")
                ? "critic"
                : task.includes("The critic found problems")
                  ? "revise"
                  : task.includes("Write the teamwork report")
                    ? "reporter"
                    : task.includes("The checks failed")
                      ? "fixer"
                      : "unknown";
      const step = (steps.get(role) ?? 0) + 1;
      steps.set(role, step);
      if (step === 1) roles.push(role);
      if (process.env.TEAMWORK_TRACE && (role === "fixer" || role === "revise")) console.error("ACTOR", role, step, lastMessage(body).slice(0, 600), role === "fixer" ? task.slice(0, 1500) : "");
      // After a submit_result that was accepted, the actor ends its turn.
      if (lastMessage(body).includes("submit_result") && messages(body).at(-1)?.role === "tool" && !/error|invalid|does not match/iu.test(lastMessage(body))) {
        return { text: "Submitted." };
      }
      switch (role) {
        case "explorer":
          return submit({ files: ["a.txt", "b.txt", "check.js"], notes: "check.js reads a.txt and b.txt." });
        case "orchestrator":
          return submit({
            tasks: [
              { id: "alpha", goal: "ALPHA: create a.txt containing ALPHA", owns: ["a.txt"], done: "a.txt holds ALPHA" },
              { id: "beta", goal: "BETA: create b.txt containing BETA", owns: ["b.txt"], done: "b.txt holds BETA" },
            ],
          });
        case "worker-alpha":
          if (step === 1) return { toolCall: { name: "Write", arguments: { file_path: join(workspace, "a.txt"), content: "ALPHA\n" } } };
          return submit({ changed: ["a.txt"], summary: "Wrote a.txt.", needs: [] });
        case "worker-beta":
          // A first attempt the critic will reject.
          if (step === 1) return { toolCall: { name: "Write", arguments: { file_path: join(workspace, "b.txt"), content: "BETTA\n" } } };
          return submit({ changed: ["b.txt"], summary: "Wrote b.txt.", needs: [] });
        case "critic":
          return submit({ approved: false, issues: [{ file: "b.txt", problem: "b.txt says BETTA; it must say BETA." }] });
        case "revise":
          // Write refuses a file the actor has not read: read it first, as a model would.
          if (step === 1) return { toolCall: { name: "Read", arguments: { file_path: join(workspace, "b.txt") } } };
          if (step === 2) return { toolCall: { name: "Write", arguments: { file_path: join(workspace, "b.txt"), content: "BETA\n" } } };
          return { text: "Fixed b.txt." };
        case "reporter":
          return { text: "# Teamwork\n\nBoth files written; the critic's issue in b.txt was fixed; node check.js passed." };
        default:
          return { text: "Fixture title" };
      }
    }
    const last = lastMessage(body);
    if (messages(body).at(-1)?.role === "user" && last.includes("SYSTEM NOTIFICATION")) {
      completionNotice = String(messages(body).at(-1)?.content ?? "");
      return { text: "The team finished." };
    }
    if (messages(body).at(-1)?.role === "tool") return { text: "Workflow started." };
    return { toolCall: { name: "CreateWorkflow", arguments: { script } } };
  };
  const harness = await startProtocolAgent(respond, { modelProperties: { contextWindow: 200_000, promptProfile: "full" } });
  workspace = harness.home.workspace;
  await writeFile(
    join(workspace, "check.js"),
    [
      'const { readFileSync } = require("node:fs");',
      'const read = (file) => { try { return readFileSync(file, "utf8").trim(); } catch { return ""; } };',
      'if (read("a.txt") !== "ALPHA" || read("b.txt") !== "BETA") { console.error("a.txt/b.txt wrong: " + read("a.txt") + " " + read("b.txt")); process.exit(1); }',
      'console.log("check passed");',
    ].join("\n"),
  );
  try {
    const ack = await harness.host.command("createSession", null, {
      workspaceId: workspace,
      config: { mode: "yolo" },
      dynamicWorkflowEnabled: true,
    });
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(sessionId);
    harness.host.heldServerRequestMethods.add("interaction/requestPermission");
    await harness.host.command("sendText", sessionId, { text: `/teamwork ${goal}` });

    // The user confirms the run and allows each workflow agent's edit when asked, as in the app.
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
    let answered = 0;
    const done = () =>
      harness.host.rows(sessionId).some((row) => row.kind === "assistantText" && row.text === "The team finished." && row.state === "complete");
    const started = Date.now();
    while (!done()) {
      assert.ok(Date.now() - started < 150_000, `timed out; roles so far: ${roles.join(", ")}`);
      for (const interaction of pending() as Array<{ interactionId: string; payload: { kind: string; options: Array<{ optionId: string; kind?: string }> } }>) {
        if (resolved.has(interaction.interactionId) || interaction.payload.kind !== "permission") continue;
        resolved.add(interaction.interactionId);
        const allow =
          interaction.payload.options.find((option) => /allow/iu.test(`${option.kind ?? ""} ${option.optionId}`) && !/always|full/iu.test(option.optionId)) ??
          interaction.payload.options[0]!;
        const answer = await harness.host.command("resolveInteraction", sessionId, { interactionId: interaction.interactionId, answer: { optionId: allow.optionId } });
        assert.equal(answer.status, "accepted", JSON.stringify(answer));
        answered += 1;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    if (process.env.TEAMWORK_TRACE) console.error("NOTICE", completionNotice, roles, [...steps]);
    assert.ok(answered >= 1, "the run confirmation was answered");
    assert.deepEqual(
      roles.filter((role) => role !== "unknown"),
      ["explorer", "orchestrator", ...roles.filter((role) => role.startsWith("worker-"))].concat(["critic", "revise", "reporter"]),
      `roles in order: ${roles.join(", ")}`,
    );
    assert.deepEqual(roles.filter((role) => role.startsWith("worker-")).sort(), ["worker-alpha", "worker-beta"]);
    assert.ok(!roles.includes("fixer"), "the check passed on the first round");
    // The workers' and the reviser's writes are real.
    assert.equal((await readFile(join(workspace, "a.txt"), "utf8")).trim(), "ALPHA");
    assert.equal((await readFile(join(workspace, "b.txt"), "utf8")).trim(), "BETA");
    // The run's return value reached the main agent.
    const resultText = /<result>([\s\S]*?)<\/result>/u.exec(completionNotice)?.[1] ?? "";
    const unescaped = resultText.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
    assert.deepEqual(JSON.parse(unescaped), { status: "checks passed", workers: 2, critic: "1 issues", revised: ["beta"] }, completionNotice);
    assert.match(completionNotice, /<status>completed<\/status>/u);
  } finally {
    await harness.close();
  }
});
