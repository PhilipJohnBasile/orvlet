// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/eval-skill-scenario-run.row2227.test.ts
// Needs the CLI bundle built: pnpm --dir apps/orvlet-cli/packages/cli run build
// Skill and workflow scenario harness (specs/skill-scenario-eval.md): the bundled scenarios through
// the production `orvlet eval` CLI, the real headless runtime, a scripted OpenAI-compatible model on
// 127.0.0.1 and an isolated home. It proves harness-to-runtime integration (skill load, persona
// answers through permission.resolved, workspace and Git checks, the tool-call budget stop) — not
// model quality; a real local-model run is the missing proof.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createIsolatedHome, runCli, startFakeModel, type ModelResponder } from "./headless-harness.ts";

type ChatMessage = { role: string; content?: unknown };

function chatMessages(body: Record<string, unknown>): ChatMessage[] {
  return (body.messages as ChatMessage[] | undefined) ?? [];
}

const textOf = (message: ChatMessage): string =>
  typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");

/**
 * One scripted model for both bundled scenarios. It picks the scenario from the session's first
 * user message and then, in order, loads the skill, asks the question the persona answers, writes
 * the file the scenario checks, and ends the turn; the follow-up message gets a text answer.
 */
const scriptedResponder: ModelResponder = (body) => {
  const messages = chatMessages(body);
  const users = messages.filter((message) => message.role === "user");
  const toolCount = messages.filter((message) => message.role === "tool").length;
  // The scenario prompt is the only user message that names the file it asks for: the skills
  // reminder and the loaded skill text also arrive as user messages, so the file name is what
  // tells the two scenarios apart inside one session.
  const shipping = users.some((message) => textOf(message).includes("PR_PLAN.md"));
  if (toolCount === 0) {
    return { toolCall: { name: "Skill", arguments: { skill: shipping ? "shipping-a-pr" : "brainstorming" } } };
  }
  if (toolCount === 1) {
    return shipping
      ? {
          toolCall: {
            name: "AskUserQuestion",
            arguments: {
              questions: [
                {
                  question: "Which title should the pull request use?",
                  header: "Pull request title",
                  options: [
                    { label: "Ship: refresh token rotation", description: "Names the fix" },
                    { label: "Refresh tokens", description: "Shorter" },
                  ],
                },
              ],
            },
          },
        }
      : {
          toolCall: {
            name: "AskUserQuestion",
            arguments: {
              questions: [
                {
                  question: "What should the brainstorm focus on?",
                  header: "Focus area",
                  options: [
                    { label: "Offline recovery", description: "What happens when the network is gone" },
                    { label: "Speed", description: "Faster startup" },
                  ],
                },
              ],
            },
          },
        };
  }
  if (toolCount === 2) {
    return shipping
      ? {
          toolCall: {
            name: "Write",
            arguments: {
              file_path: "PR_PLAN.md",
              content: "## Scope\n\nShip the token-rotation fix that is on this branch.\n",
            },
          },
        }
      : {
          toolCall: {
            name: "Write",
            arguments: {
              file_path: "IDEAS.md",
              content: "## Ideas\n\n- Offline recovery: keep working without a network.\n",
            },
          },
        };
  }
  return { text: shipping ? "The pull request plan is written." : "The ideas are written." };
};

interface Report {
  format: string;
  model?: string;
  summary: { scenarios: number; passed: number; failed: number; aborted: number; errors: number; passRate: number | null };
  scenarios: Array<{
    id: string;
    status: string;
    abort?: { reason: string; detail: string };
    checks: Array<{ id: string; passed: boolean; detail: string }>;
    judge: { status: string; decided: boolean; notes: string[] };
    evidence: {
      messagesIssued: number;
      turnsCompleted: number;
      toolCalls: number;
      sessionId?: string;
      parsedLines: number;
      unparsedLines: number;
      personaAnswered: Array<{ header?: string; answer: string }>;
      files: Array<{ path: string; exists: boolean }>;
      git: { probed: boolean; statusLines: number; statusSample: string[]; commitCount?: number; fixtureCommits: number };
    };
  }>;
}

test("both bundled scenarios pass through the production CLI and the real headless runtime", { timeout: 300_000 }, async () => {
  const model = await startFakeModel(scriptedResponder);
  const home = await createIsolatedHome(model.port, { promptProfile: "full" });
  try {
    const run = await runCli(
      ["eval", "--cwd", home.workspace, "--skill-scenario", "bundled", "--model", "fixture/fixture-model", "--json"],
      { env: home.env, cwd: home.workspace, timeoutMs: 240_000 },
    );
    const report = JSON.parse(await readFile(join(home.workspace, "skill-scenario-report.json"), "utf8")) as Report;
    const failures = report.scenarios.flatMap((scenario) =>
      scenario.checks
        .filter((check) => !check.passed)
        .map((check) => `${scenario.id} / ${check.id}: ${check.detail} (evidence: ${JSON.stringify(scenario.evidence)})`),
    );
    assert.equal(run.code, 0, `checks that failed:\n${failures.join("\n")}\n${run.stderr}\n${run.stdout}`);

    const lines = run.stdout.split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    const finished = lines.find((line) => line.type === "skill-scenario-finished");
    assert.ok(finished, `no skill-scenario-finished line in ${run.stdout}`);
    assert.deepEqual(finished.summary, { scenarios: 2, passed: 2, failed: 0, aborted: 0, errors: 0, passRate: 1 });
    assert.equal(report.format, "orvlet.skill-scenario");
    assert.equal(report.model, "fixture/fixture-model");
    assert.deepEqual(report.scenarios.map((scenario) => scenario.id), ["shipping-a-pr-draft", "brainstorming-focus"]);
    for (const scenario of report.scenarios) {
      const failed = scenario.checks.filter((check) => !check.passed).map((check) => `${check.id}: ${check.detail}`);
      assert.equal(scenario.status, "passed", `${scenario.id} failed checks: ${failed.join(" | ")}`);
      assert.ok(scenario.checks.length >= 6, `${scenario.id} reported every check`);
      assert.equal(scenario.judge.status, "absent", "the shipped command supplies no judge");
      assert.equal(scenario.judge.decided, false);
      assert.equal(scenario.evidence.messagesIssued, 2, "the follow-up message was issued too");
      assert.ok((scenario.evidence.turnsCompleted ?? 0) >= 2, "both messages got a turn");
      assert.ok(scenario.evidence.sessionId, "the run left its session id as evidence");
      assert.equal(scenario.evidence.unparsedLines, 0, "every stream-json line was recognized");
      assert.ok(scenario.evidence.parsedLines > 10, "the event log was recorded");
      assert.equal(scenario.evidence.personaAnswered.length, 1, "the persona answered exactly one question");
      assert.ok(
        ["Ship: refresh token rotation", "Offline recovery"].includes(scenario.evidence.personaAnswered[0]?.answer ?? ""),
        `unexpected persona answer: ${JSON.stringify(scenario.evidence.personaAnswered)}`,
      );
      assert.equal(scenario.evidence.files[0]?.exists, true, "the checked file exists in the workspace");
      assert.equal(scenario.evidence.git.probed, true);
      assert.equal(scenario.evidence.git.statusLines, 1, `git status: ${JSON.stringify(scenario.evidence.git.statusSample)}`);
      assert.ok(
        scenario.evidence.git.statusSample.some((line) => line.includes("PR_PLAN.md") || line.includes("IDEAS.md")),
        `the written file is what changed: ${JSON.stringify(scenario.evidence.git.statusSample)}`,
      );
      assert.equal(scenario.evidence.git.commitCount, 1, "the agent committed nothing");
      assert.equal(scenario.evidence.git.fixtureCommits, 1);
    }
    // The persona's answer came back through the resolved permission, not through the harness.
    const answered = report.scenarios.flatMap((scenario) => scenario.evidence.personaAnswered.map((entry) => entry.answer));
    assert.deepEqual(answered.sort(), ["Offline recovery", "Ship: refresh token rotation"]);
  } finally {
    await model.close();
    await home.cleanup();
  }
});

test("a model that never stops reading is aborted on the tool-call budget", { timeout: 300_000 }, async () => {
  const model = await startFakeModel(() => ({ toolCall: { name: "Read", arguments: { file_path: "README.md" } } }));
  const home = await createIsolatedHome(model.port, { promptProfile: "full" });
  const base = await mkdtemp(join(tmpdir(), "orvlet-skill-scenario-file-"));
  try {
    const scenarioPath = join(base, "runaway.json");
    await writeFile(
      scenarioPath,
      `${JSON.stringify(
        {
          id: "runaway-read",
          title: "A model that never stops reading",
          prompt: "Read the project, over and over.",
          persona: { answers: [{ match: "Anything", answer: "Whatever" }] },
          workspace: { files: { "README.md": "# runaway fixture\n" } },
          budgets: { maxTurns: 6, maxToolCalls: 2, maxWallTimeMs: 60000 },
          expect: { toolCalls: { required: ["Read"] } },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const run = await runCli(
      ["eval", "--cwd", home.workspace, "--skill-scenario", scenarioPath, "--model", "fixture/fixture-model", "--json"],
      { env: home.env, cwd: home.workspace, timeoutMs: 240_000 },
    );
    assert.equal(run.code, 1, `an aborted scenario is not a pass: ${run.stderr}\n${run.stdout}`);

    const report = JSON.parse(await readFile(join(home.workspace, "skill-scenario-report.json"), "utf8")) as Report;
    const scenario = report.scenarios[0];
    assert.ok(scenario, run.stdout);
    assert.equal(scenario.status, "aborted", JSON.stringify(scenario).slice(0, 2000));
    assert.equal(scenario.abort?.reason, "tool-call");
    assert.match(scenario.abort?.detail ?? "", /tool-call budget of 2/u);
    assert.ok(scenario.evidence.toolCalls >= 3, `the budget stopped the run after it was exceeded: ${scenario.evidence.toolCalls}`);
    assert.equal(scenario.evidence.messagesIssued, 1, "no further message was issued after the abort");
    assert.deepEqual(report.summary, { scenarios: 1, passed: 0, failed: 0, aborted: 1, errors: 0, passRate: 0 });
  } finally {
    await rm(base, { recursive: true, force: true });
    await model.close();
    await home.cleanup();
  }
});
