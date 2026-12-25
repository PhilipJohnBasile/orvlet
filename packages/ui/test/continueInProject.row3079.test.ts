// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/continueInProject.row3079.test.ts
// specs/session-continuation-commands.md, "Continue in another project": the other open projects
// are listed by identity, the new task is prefilled in the destination with the summary, touched
// files and a back-link, and the source task is only read.
import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletMessageWithParts } from "@orvlet/shared";
import type { SuggestedTaskStartRequest } from "../src/lib/suggestedTaskStart.js";
import {
  buildProjectContinuationFirstMessage,
  listContinuationProjects,
  runContinueInProject,
  type ContinueInProjectDeps,
} from "../src/v4/continueInProject.js";

const message = (role: "user" | "assistant", text: string) =>
  ({ info: { role }, parts: [{ type: "text", text }] }) as unknown as OrvletMessageWithParts;

function fakeDeps(options: { summaryFails?: boolean; startFails?: boolean } = {}) {
  const started: SuggestedTaskStartRequest[] = [];
  const notices: string[] = [];
  const reads: string[] = [];
  const deps: ContinueInProjectDeps = {
    readSession: async (params) => {
      reads.push(`${params.workspacePath}:${params.sessionId}`);
      return {
        session: { title: "Fix parser" },
        settings: { model: { current: { providerId: "p", modelId: "task-model" } } },
        messages: [message("user", "Fix the parser"), message("assistant", "Fixed half")],
      };
    },
    generateWorkspaceText: async () => {
      if (options.summaryFails) throw new Error("provider down");
      return { text: "- parser half fixed" };
    },
    startTask: (request) => {
      started.push(request);
      return !options.startFails;
    },
    notify: (text) => notices.push(text),
  };
  return { deps, started, notices, reads };
}

const source = { workspacePath: "/work/alpha", sessionId: "task-1", projectLabel: "alpha" };
const destination = { label: "beta", workspacePath: "/work/beta" };

test("other open projects are listed by identity, not by path alone", () => {
  const projects = listContinuationProjects(
    [
      { label: "alpha", workspacePath: "/work/alpha" },
      { label: "beta", workspacePath: "/work/beta" },
      { label: "beta again", workspacePath: "/work/beta" },
      {
        label: "alpha remote",
        workspacePath: "/work/alpha",
        workspaceIdentity: "ssh://host/work/alpha",
      },
    ],
    { workspacePath: "/work/alpha" },
  );
  assert.deepEqual(
    projects.map((project) => project.label),
    ["beta", "alpha remote"],
  );
  assert.deepEqual(
    listContinuationProjects([{ label: "alpha", workspacePath: "/work/alpha" }], source),
    [],
  );
});

test("the first message carries the back-link, summary and touched files", () => {
  assert.equal(
    buildProjectContinuationFirstMessage({
      title: "Fix parser",
      sourceProjectLabel: "alpha",
      summary: "- parser half fixed",
      touchedPaths: ["src/parser.ts", "src/lexer.ts"],
    }),
    [
      'Continuing from the task "Fix parser" in the project alpha. That task stays there; this is a new task in this project. Summary of that task:',
      "",
      "- parser half fixed",
      "",
      "Files that task touched:",
      "- src/parser.ts",
      "- src/lexer.ts",
      "",
      "Continue this work in this project.",
    ].join("\n"),
  );
});

test("running starts a prefilled task in the destination and only reads the source", async () => {
  const { deps, started, notices, reads } = fakeDeps();
  const result = await runContinueInProject(deps, source, destination);
  assert.equal(result, "started");
  assert.deepEqual(reads, ["/work/alpha:task-1"]);
  assert.equal(started.length, 1);
  assert.equal(started[0]!.workspacePath, "/work/beta");
  assert.equal(started[0]!.workspaceIdentity, undefined);
  assert.equal(started[0]!.submit, false);
  assert.match(started[0]!.prompt, /Continuing from the task "Fix parser" in the project alpha\./);
  assert.match(started[0]!.prompt, /- parser half fixed/);
  assert.deepEqual(notices, ["Summarizing this task…"]);
});

test("a remote destination is addressed by identity and remote session id", async () => {
  const { deps, started } = fakeDeps();
  const result = await runContinueInProject(deps, source, {
    label: "gamma",
    workspacePath: "/work/alpha",
    workspaceIdentity: "ssh://host/work/alpha",
    remoteSessionId: "remote-1",
  });
  assert.equal(result, "started");
  assert.equal(started[0]!.workspaceIdentity, "ssh://host/work/alpha");
  assert.equal(started[0]!.remoteSessionId, "remote-1");
});

test("the same project is refused and a failed summary starts nothing", async () => {
  const same = fakeDeps();
  assert.equal(
    await runContinueInProject(same.deps, source, { label: "alpha", workspacePath: "/work/alpha" }),
    "refused",
  );
  assert.equal(same.started.length, 0);

  const failing = fakeDeps({ summaryFails: true });
  assert.equal(await runContinueInProject(failing.deps, source, destination), "failed");
  assert.equal(failing.started.length, 0);
  assert.match(failing.notices.at(-1)!, /Could not summarize this task: provider down/);
});
