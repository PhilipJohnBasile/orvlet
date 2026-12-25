// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/tui/test/tui-git-status-line.row1857.test.tsx
// Status line with branch, pull request and branch changes (specs/tui.md, "Status line"; ledger row 1857):
// segment text and theme-aware tones, the rendered app asking the loader (once on start, again after a
// turn ends, never while a turn runs, and not at all when no Git item is shown), and tones in both themes.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import type { TuiGitStatus, TuiGitStatusLoader } from "@orvlet/contracts";
import { testRender } from "@mbears/opentui-react/test-utils";
import React, { act } from "react";
import { TuiApp } from "../src/app.tsx";
import { formatChanges, formatPullRequest, tuiStatusLineSegments } from "../src/app-status-line.ts";
import { statusToneColor } from "../src/app-input-status.tsx";
import { EMPTY_TUI_SESSION_COST } from "../src/app-session-cost.ts";
import { palette, setActiveTuiThemeMode } from "../src/theme/index.ts";
import type { TuiOptions } from "../src/types.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const BASE = { model: "m", effort: "", cost: EMPTY_TUI_SESSION_COST };

test("pull request and changes text: states, checks, review and an empty diff", () => {
  assert.equal(formatPullRequest(undefined), undefined);
  assert.equal(formatPullRequest({ number: 12, state: "open", checks: "passing" }), "PR #12 open, checks passing");
  assert.equal(formatPullRequest({ number: 12, state: "open", checks: "failing", review: "changes-requested" }), "PR #12 open, checks failing, changes requested");
  assert.equal(formatPullRequest({ number: 12, state: "draft", checks: "pending" }), "PR #12 draft, checks pending");
  assert.equal(formatPullRequest({ number: 12, state: "open", review: "approved" }), "PR #12 open, approved");
  assert.equal(formatPullRequest({ number: 12, state: "merged", checks: "passing", review: "approved" }), "PR #12 merged");
  assert.equal(formatPullRequest({ number: 12, state: "closed" }), "PR #12 closed");
  assert.equal(formatChanges(undefined), undefined);
  assert.equal(formatChanges({ files: 0, added: 0, removed: 0 }), undefined, "a clean checkout shows nothing");
  assert.equal(formatChanges({ files: 1, added: 3, removed: 0 }), "1 file +3 -0");
  assert.equal(formatChanges({ files: 3, added: 42, removed: 7 }), "3 files +42 -7");
});

test("segments take the fresh branch over the startup snapshot and carry a tone per pull request state", () => {
  const git = (pullRequest: TuiGitStatus["pullRequest"]): TuiGitStatus => ({ branch: "fix/login", changes: { files: 3, added: 42, removed: 7 }, pullRequest });
  const segments = tuiStatusLineSegments(["branch", "changes", "pr"], { ...BASE, branch: "main", git: git({ number: 12, state: "open", checks: "passing" }) });
  assert.deepEqual(segments.map((segment) => [segment.item, segment.text, segment.tone]), [
    ["branch", "fix/login", undefined],
    ["changes", "3 files +42 -7", "accent"],
    ["pr", "PR #12 open, checks passing", "success"],
  ]);
  const toneOf = (pullRequest: NonNullable<TuiGitStatus["pullRequest"]>) =>
    tuiStatusLineSegments(["pr"], { ...BASE, git: git(pullRequest) })[0]?.tone;
  assert.equal(toneOf({ number: 1, state: "open", checks: "failing" }), "danger");
  assert.equal(toneOf({ number: 1, state: "open", review: "changes-requested" }), "danger");
  assert.equal(toneOf({ number: 1, state: "closed" }), "danger");
  assert.equal(toneOf({ number: 1, state: "merged" }), "accent");
  assert.equal(toneOf({ number: 1, state: "open", checks: "pending" }), "warning");
  assert.equal(toneOf({ number: 1, state: "draft" }), "warning");
  assert.equal(toneOf({ number: 1, state: "open", review: "approved" }), "success");
  assert.equal(toneOf({ number: 1, state: "open" }), "muted");
  // Without Git facts the startup branch still shows and the other items are left out.
  assert.deepEqual(tuiStatusLineSegments(["branch", "changes", "pr"], { ...BASE, branch: "main" }).map((segment) => segment.text), ["main"]);
});

test("tones are colours of the active theme: they differ between the dark and the light theme", () => {
  const colors = (mode: "dark" | "light") => {
    setActiveTuiThemeMode(mode);
    return {
      success: statusToneColor("success", undefined),
      danger: statusToneColor("danger", undefined),
      warning: statusToneColor("warning", undefined),
      accent: statusToneColor("accent", undefined),
      paletteSuccess: palette.success,
    };
  };
  const dark = colors("dark");
  const light = colors("light");
  try {
    assert.equal(dark.success, dark.paletteSuccess);
    assert.equal(light.success, light.paletteSuccess);
    assert.notDeepEqual(dark, light, "the theme decides the colours");
    assert.notEqual(dark.success, dark.danger);
    assert.notEqual(light.success, light.danger);
  } finally {
    setActiveTuiThemeMode("dark");
  }
});

/** Waits in real time (a turn takes a moment) while the renderer keeps drawing. */
async function eventually(setup: Awaited<ReturnType<typeof testRender>>, predicate: (frame: string) => boolean): Promise<string> {
  for (let pass = 0; pass < 100; pass += 1) {
    const frame = setup.captureCharFrame();
    if (predicate(frame)) return frame;
    await act(async () => {
      await sleep(50);
      await setup.renderOnce();
    });
  }
  const last = setup.captureCharFrame();
  assert.ok(predicate(last), `Timed out. Last frame:\n${last}`);
  return last;
}

async function mountWith(options: Partial<TuiOptions>) {
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  const full: TuiOptions = {
    noColor: true,
    stderr: stream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    stdout: stream,
    initialMode: "build",
    initialModel: "fixture/model-a",
    terminalEnv: {},
    submitPrompt: async () => ({ response: "Done." }),
    ...options,
  };
  return testRender(
    React.createElement(TuiApp, {
      options: full,
      onExit: () => undefined,
      copySelection: async () => ({ status: "empty" }) as never,
      hasCopyableSelection: () => false,
    }),
    { width: 120, height: 30 },
  );
}

test("the rendered status line shows the branch, changes and pull request, and reads them again after a turn", async () => {
  const requests: Array<{ pullRequest: boolean }> = [];
  let call = 0;
  const loadGitStatus: TuiGitStatusLoader = async (request) => {
    requests.push(request);
    call += 1;
    return {
      branch: "fix/login",
      changes: call === 1 ? { files: 3, added: 42, removed: 7 } : { files: 4, added: 50, removed: 7 },
      pullRequest: call === 1 ? { number: 12, state: "open", checks: "pending" } : { number: 12, state: "open", checks: "passing" },
    };
  };
  let turnRunning = false;
  const setup = await mountWith({
    preferences: { statusLine: ["model", "branch", "changes", "pr"] },
    loadGitStatus: async (request, signal) => {
      assert.equal(turnRunning, false, "nothing is read while a turn runs");
      return loadGitStatus(request, signal);
    },
    workspaceGitBranch: "main",
    // A turn takes a moment, as a model's does, so the screen shows it as busy.
    submitPrompt: async () => {
      turnRunning = true;
      await sleep(250);
      turnRunning = false;
      return { response: "Done." };
    },
  });
  try {
    const first = await setup.waitForFrame((text) => text.includes("PR #12 open, checks pending"));
    assert.match(first, /fix\/login/u, "the fresh branch replaces the startup one");
    assert.match(first, /3 files \+42 -7/u);
    assert.deepEqual(requests, [{ pullRequest: true }], "one read on start, with the pull request lookup");
    await act(async () => {
      await setup.mockInput.typeText("hello");
      setup.mockInput.pressEnter();
    });
    const second = await eventually(setup, (text) => text.includes("PR #12 open, checks passing"));
    assert.match(second, /4 files \+50 -7/u);
    assert.equal(requests.length, 2, "one more read after the turn ended, none while it ran");
  } finally {
    setup.renderer.destroy();
  }
});

test("no Git item, no read; branch alone asks without the pull request lookup", async () => {
  const requests: Array<{ pullRequest: boolean }> = [];
  const loadGitStatus: TuiGitStatusLoader = async (request) => {
    requests.push(request);
    return { branch: "main" };
  };
  const plain = await mountWith({ preferences: { statusLine: ["model", "mode"] }, loadGitStatus });
  try {
    await plain.waitForFrame((text) => text.includes("fixture/model-a"));
    await sleep(100);
    assert.deepEqual(requests, [], "the loader is never called when no Git item is shown");
  } finally {
    plain.renderer.destroy();
  }
  const branchOnly = await mountWith({ preferences: { statusLine: ["model", "branch"] }, loadGitStatus });
  try {
    await branchOnly.waitForFrame((text) => text.includes("main"));
    assert.deepEqual(requests, [{ pullRequest: false }]);
  } finally {
    branchOnly.renderer.destroy();
  }
});

test("a loader that fails leaves the items out without an error", async () => {
  const setup = await mountWith({
    preferences: { statusLine: ["model", "pr", "changes"] },
    loadGitStatus: async () => {
      throw new Error("gh is not installed");
    },
  });
  try {
    const frame = await setup.waitForFrame((text) => text.includes("fixture/model-a"));
    await sleep(100);
    assert.doesNotMatch(setup.captureCharFrame(), /PR #|gh is not installed/u);
    assert.match(frame, /fixture\/model-a/u);
  } finally {
    setup.renderer.destroy();
  }
});
