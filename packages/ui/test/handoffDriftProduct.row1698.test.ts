// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/handoffDriftProduct.row1698.test.ts
// Row 1698 product path (specs/session-continuation-commands.md): /handoff records the marker
// through the real Git and file services the composer wires in, and a sent brief reports drift
// (changed files, symbol diffs, head) or "unknown" — against a real temporary Git repository.
import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import type { ModelSelection, OrvletMessageWithParts } from "@orvlet/shared";
import { collectHandoffTouchedPaths, HANDOFF_DRIFT_HEADING, parseHandoffWorkspaceMarker } from "@orvlet/shared";
import { createFileService } from "../../services/src/file/fileService.ts";
import { createGitService } from "../../services/src/git/gitService.ts";
import {
  commitFiles,
  initRepo,
  makeTempDir,
  useFixtureGitEnvironment,
} from "../../services/test/fixtures/gitRepoFixture.ts";
import type { SuggestedTaskStartRequest } from "../src/lib/suggestedTaskStart.ts";
import { checkHandoffDriftBeforeSend, readHandoffWorkspaceMarker } from "../src/v4/handoffWorkspaceMarker.ts";
import { runTaskContinuation, type TaskContinuationDeps } from "../src/v4/sessionContinuation.ts";

const model: ModelSelection = { providerId: "local", modelId: "m" } as ModelSelection;
const message = (role: "user" | "assistant", parts: unknown[]) =>
  ({ info: { role }, parts }) as unknown as OrvletMessageWithParts;

async function handoffBrief(repo: string, services: Parameters<typeof readHandoffWorkspaceMarker>[0]) {
  let started: SuggestedTaskStartRequest | null = null;
  const notices: string[] = [];
  // The same deps object useSessionContinuationCommands builds.
  const deps: TaskContinuationDeps = {
    readSession: async () => ({
      session: { title: "Scoring", model },
      settings: { model: { current: model } },
      messages: [
        message("user", [{ type: "text", text: "Refactor the scorer" }]),
        message("assistant", [
          { type: "tool", tool: "Edit", state: { status: "completed", input: { file_path: join(repo, "src/score.ts") } } },
          { type: "tool", tool: "Read", state: { status: "completed", input: { file_path: join(repo, "README.md") } } },
          { type: "text", text: "Done." },
        ]),
      ],
    }),
    generateWorkspaceText: async () => ({ text: "## Goal\nFinish the scorer." }),
    readWorkspaceMarker: (target, touchedPaths) => readHandoffWorkspaceMarker(services, target.workspacePath, touchedPaths),
    startTask: (request) => {
      started = request;
      return true;
    },
    notify: (text) => notices.push(text),
  };
  const outcome = await runTaskContinuation(deps, { workspacePath: repo, sessionId: "s1" }, { kind: "handoff" });
  assert.equal(outcome, "started");
  assert.ok(started, "the handoff opened a new task");
  return (started as SuggestedTaskStartRequest).prompt;
}

test("row 1698: touched paths come from edit tools inside the workspace only", () => {
  const paths = collectHandoffTouchedPaths(
    [
      message("assistant", [
        { type: "tool", tool: "Write", state: { input: { file_path: "/repo/a.ts" } } },
        { type: "tool", tool: "Edit", state: { input: { file_path: "/elsewhere/b.ts" } } },
        { type: "tool", tool: "Read", state: { input: { file_path: "/repo/c.ts" } } },
        { type: "tool", tool: "apply_patch", state: { input: { path: "src/d.py" } } },
        { type: "tool", tool: "Edit", state: { input: { file_path: "../escape.ts" } } },
        { type: "tool", tool: "Write", state: { input: { file_path: "/repo/a.ts" } } },
      ]),
    ],
    "/repo/",
  );
  assert.deepEqual(paths, ["a.ts", "src/d.py"]);
});

test("row 1698: /handoff records head, branch and touched symbols through the real Git and file services; a later send reports drift", async () => {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-row1698-");
  try {
    const repo = await initRepo(join(temp.path, "repo"));
    const head1 = await commitFiles(repo, "init", {
      "src/score.ts": "export function computeScore(x: number): number { return x; }\nexport function oldHelper(): void {}\n",
      "README.md": "# r\n",
    });
    const services = { gitService: createGitService(), fileService: createFileService() };
    const brief = await handoffBrief(repo, services);
    const recorded = parseHandoffWorkspaceMarker(brief);
    assert.ok(recorded, "the brief embeds a marker");
    assert.equal(recorded.headSha, head1);
    assert.equal(recorded.branch, "main");
    assert.equal(recorded.dirty, false);
    assert.deepEqual(Object.keys(recorded.files), ["src/score.ts"], "only the edited file is recorded");
    assert.deepEqual(
      recorded.symbols["src/score.ts"]!.map((s) => s.name),
      ["computeScore", "oldHelper"],
    );

    // Sending the brief right away: unchanged.
    const notices: string[] = [];
    const same = await checkHandoffDriftBeforeSend(brief, services, repo, (m) => notices.push(m));
    assert.equal(same.report?.status, "unchanged");
    assert.ok(same.text.includes(HANDOFF_DRIFT_HEADING));
    // A message already checked is not checked again.
    const again = await checkHandoffDriftBeforeSend(same.text, services, repo, (m) => notices.push(m));
    assert.equal(again.report, null);
    assert.equal(again.text, same.text);

    // The workspace moves on: a new commit changes a signature, adds and removes a symbol; an
    // uncommitted new file appears.
    await commitFiles(repo, "v2", {
      "src/score.ts":
        "export function computeScore(x: number, scale: number): number { return x * scale; }\nexport function newHelper(): void {}\n",
    });
    await writeFile(join(repo, "src/extra.ts"), "export const VERSION = 2;\n");
    const drift = await checkHandoffDriftBeforeSend(brief, services, repo, (m) => notices.push(m));
    assert.equal(drift.report?.status, "changed");
    assert.equal(drift.report?.headChanged, true);
    assert.equal(drift.report?.dirtyChanged, true);
    assert.deepEqual(
      drift.report?.changedFiles.map((f) => `${f.path}:${f.change}`),
      ["src/extra.ts:added", "src/score.ts:modified"],
    );
    assert.deepEqual(
      drift.report?.symbolDiffs.map((s) => `${s.path}:${s.name}:${s.change}`),
      [
        "src/extra.ts:VERSION:added",
        "src/score.ts:computeScore:modified",
        "src/score.ts:newHelper:added",
        "src/score.ts:oldHelper:removed",
      ],
    );
    assert.match(drift.text, /### Workspace drift since this handoff\nWorkspace drift: changed/u);
    assert.match(notices.at(-1)!, /^Workspace drift: changed/u);

    // The repository disappears (or a remote Host cannot be read): "unknown", never "unchanged".
    await rm(join(repo, ".git"), { recursive: true, force: true });
    const unknown = await checkHandoffDriftBeforeSend(brief, services, repo, (m) => notices.push(m));
    assert.equal(unknown.report?.status, "unknown");
    const noServices = await checkHandoffDriftBeforeSend(brief, null, repo, (m) => notices.push(m));
    assert.equal(noServices.report?.status, "unknown");
    assert.match(notices.at(-1)!, /unknown/u);

    // Ordinary messages pass through untouched.
    const plain = await checkHandoffDriftBeforeSend("hello", services, repo, () => assert.fail("no notice"));
    assert.deepEqual(plain, { text: "hello", report: null });
  } finally {
    restore();
    await temp.cleanup();
  }
});
