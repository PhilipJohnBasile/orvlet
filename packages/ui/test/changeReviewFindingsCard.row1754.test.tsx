// Row 1754 (specs/change-review.md, "Findings card"): a finished review's findings appear as a card
// grouped by file; Walk through in diff steps to each finding at its line with Fix this one and
// Dismiss; Apply fixes sends one message asking the task to fix every finding still open. The real
// controller (useChangeReview) and card run against a fake task connection that records commands.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { GitDiffResult } from "@orvlet/shared";
import type { ChangeReviewFinding } from "@orvlet/shared/change-review";
import { V4_WIRE_PROTOCOL_VERSION } from "@orvlet/shared/orvlet-protocol-v4";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { anchorChangeReviewFindings, getChangeReviewKey } from "../src/lib/changeReview.js";
import { useChangeReviewStore } from "../src/lib/changeReviewStore.js";
import { getReviewDiffFingerprint } from "../src/GitPane/reviewState.js";
import { useChangeReview, type ChangeReviewFindingView } from "../src/GitPane/useChangeReview.js";
import { ChangeReviewFindingsCard, groupFindingsByFile } from "../src/GitPane/ChangeReviewFindingsCard.js";
import type { GitPaneFileChange } from "../src/hooks/useGitRepository.js";

const patchFor = (path: string) =>
  [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -10,4 +10,5 @@",
    "   let total = 0;",
    "-  for (let i = 0; i < values.length; i++) {",
    "+  for (let i = 0; i <= values.length; i++) {",
    "+    // count",
    "     total += values[i];",
    "   }",
    "",
  ].join("\n");

const diffFor = (path: string): GitDiffResult => ({ path: `/w/${path}`, availability: "patch", patch: patchFor(path), beforeContent: null, afterContent: null, summary: null }) as GitDiffResult;

const change = (path: string): GitPaneFileChange =>
  ({
    path: `/w/${path}`,
    repoRelativePath: path,
    workspaceRelativePath: path,
    kind: "modified",
    section: "unstaged",
    added: 2,
    removed: 1,
    isStaged: false,
    isUntracked: false,
    isConflicted: false,
    diff: null,
  }) as GitPaneFileChange;

const CHANGES = [change("src/a.ts"), change("src/b.ts")];
const finding = (extra: Partial<ChangeReviewFinding>): ChangeReviewFinding => ({
  path: "src/a.ts",
  startLine: 11,
  endLine: 11,
  severity: "high",
  title: "Off by one",
  body: "Use <.",
  ...extra,
});

function seedReview(): string {
  const key = getChangeReviewKey({ workspacePath: "/w", sourceId: "unstaged" });
  const reviewed = CHANGES.map((item) => ({
    changePath: item.path,
    displayPath: item.workspaceRelativePath,
    patch: patchFor(item.workspaceRelativePath),
    fingerprint: getReviewDiffFingerprint({ added: item.added, removed: item.removed, diff: diffFor(item.workspaceRelativePath) }),
  }));
  const anchored = anchorChangeReviewFindings(
    [
      finding({ path: "src/b.ts", startLine: 12, endLine: 12, title: "Comment is wrong", severity: "low" }),
      finding({ title: "Off by one" }),
      finding({ startLine: 12, endLine: 12, title: "Unused counter", severity: "medium" }),
    ],
    reviewed,
  );
  const store = useChangeReviewStore.getState();
  store.clear(key);
  store.begin(key, "op-1", "Unstaged", Date.now());
  store.updateRunning(key, "op-1", {
    status: "done",
    finishedAt: Date.now(),
    reviewed,
    skipped: [],
    findings: anchored.findings,
    droppedCount: 0,
    summary: null,
  });
  return key;
}

async function mount() {
  const commands: Array<{ type: string; sessionId: string; text: string }> = [];
  const agent = {
    async helloConversationV4() {
      return { kind: "hello", protocolVersion: V4_WIRE_PROTOCOL_VERSION, connectionId: "t", clientMode: "desktop-continuous", deliveryProfile: "continuous", serverTime: Date.now(), capabilities: { nativeDialogs: false, localTerminal: false, binaryFrames: false, compression: "none" }, auth: {} };
    },
    async initializeConversationV4() {},
    async sendConversationCommandV4({ envelope }: { envelope: { commandId: string; type: string; sessionId: string; payload: { text: string } } }) {
      commands.push({ type: envelope.type, sessionId: envelope.sessionId, text: envelope.payload.text });
      return { commandId: envelope.commandId, status: "accepted", revisionAtDecision: 1 };
    },
    onDynamicChangeReviewProgress: () => () => ({ dispose() {} }),
    onDynamicConversationFrame: () => () => ({ dispose() {} }),
    onDynamicSessionsIndexFrame: () => () => ({ dispose() {} }),
    onAgentRuntimeRestarted: () => ({ dispose() {} }),
  };
  const services = { gitService: {}, orvletAgentService: agent, fileService: {} } as unknown as IServiceAccessor;
  const revealed: ChangeReviewFindingView[] = [];
  function Harness() {
    const review = useChangeReview({
      workspacePath: "/w",
      taskId: "task-1",
      sourceId: "unstaged",
      sourceLabel: "Unstaged",
      changes: CHANGES,
      getLoadedDiff: (item) => diffFor(item.workspaceRelativePath),
    });
    return <ChangeReviewFindingsCard review={review} onReveal={(item) => revealed.push(item)} />;
  }
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <ServiceProvider services={services}>
        <TabStoreProvider>
          <Harness />
        </TabStoreProvider>
      </ServiceProvider>,
    ),
  );
  const q = (testId: string) => container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  const click = async (testId: string) => {
    const element = q(testId);
    assert.ok(element, `${testId} is shown`);
    await act(async () => element.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  };
  return { container, root, commands, revealed, q, click };
}

test("row 1754: findings are grouped by file in the pane's order, each file by line", () => {
  const key = seedReview();
  const entry = useChangeReviewStore.getState().entries[key]!;
  const views = entry.findings.map((item) => ({ ...item, stale: false, sent: false }));
  const groups = groupFindingsByFile(views);
  assert.deepEqual(
    groups.map((group) => [group.path, group.findings.map((item) => `${item.startLine}:${item.title}`)]),
    [
      ["src/b.ts", ["12:Comment is wrong"]],
      ["src/a.ts", ["11:Off by one", "12:Unused counter"]],
    ],
  );
});

test("row 1754: Walk through steps to each finding, Fix this one sends it, Dismiss removes it, Apply fixes sends the rest", async () => {
  const key = seedReview();
  const { container, root, commands, revealed, q, click } = await mount();
  try {
    const card = q("change-review-findings-card");
    assert.ok(card, "the card appears for a finished review");
    assert.match(card.textContent ?? "", /3 open findings in 2 files/);
    // The controller lists findings in the pane's file order: a.ts (by line), then b.ts.
    assert.deepEqual(
      [...container.querySelectorAll('[data-testid="change-review-findings-group"]')].map((group) => group.textContent?.split(" · ")[0]),
      ["src/a.ts", "src/b.ts"],
    );

    await click("change-review-walk-start");
    assert.equal(q("change-review-walk-position")?.textContent, "1 of 3");
    assert.equal(q("change-review-walk-location")?.textContent, "src/a.ts · line 11");
    assert.deepEqual(revealed.map((item) => [item.path, item.startLine]), [["src/a.ts", 11]]);

    await click("change-review-walk-next");
    assert.equal(q("change-review-walk-position")?.textContent, "2 of 3");
    assert.deepEqual(revealed.at(-1) && [revealed.at(-1)!.path, revealed.at(-1)!.startLine], ["src/a.ts", 12]);

    // Fix this one: one steer for this finding; the walk moves on.
    await click("change-review-walk-fix");
    assert.equal(commands.length, 1);
    assert.equal(commands[0]?.type, "sendText");
    assert.equal(commands[0]?.sessionId, "task-1");
    assert.match(commands[0]!.text, /Fix this review finding \(medium\): Unused counter/);
    assert.doesNotMatch(commands[0]!.text, /Off by one/);
    assert.equal(q("change-review-walk-position")?.textContent, "3 of 3");
    assert.equal(q("change-review-walk-location")?.textContent, "src/b.ts · line 12");

    // Dismiss the last one: it leaves the card and the walk goes back to the previous finding.
    await click("change-review-walk-dismiss");
    assert.ok(useChangeReviewStore.getState().entries[key]!.dismissedIds.length === 1);
    assert.match(q("change-review-findings-card")?.textContent ?? "", /2 open findings in 1 file/);
    assert.equal(q("change-review-walk-position")?.textContent, "2 of 2");

    // Apply fixes: only the finding that is neither sent nor dismissed.
    assert.match(q("change-review-apply-fixes")?.textContent ?? "", /Apply fixes \(1\)/);
    await click("change-review-apply-fixes");
    assert.equal(commands.length, 2);
    assert.match(commands[1]!.text, /^Fix this review finding\. Change only what each finding needs/);
    assert.match(commands[1]!.text, /Off by one/);
    assert.doesNotMatch(commands[1]!.text, /Unused counter|Comment is wrong/);
    assert.equal(q("change-review-apply-fixes")?.disabled, true, "nothing is left to send");
  } finally {
    await act(async () => root.unmount());
    useChangeReviewStore.getState().clear(key);
  }
});

test("row 1754: Apply fixes sends every open finding in one message", async () => {
  const key = seedReview();
  const { root, commands, q, click } = await mount();
  try {
    assert.match(q("change-review-apply-fixes")?.textContent ?? "", /Apply fixes \(3\)/);
    await click("change-review-apply-fixes");
    assert.equal(commands.length, 1);
    assert.match(commands[0]!.text, /^Fix all 3 of these review findings\./);
    for (const title of ["Off by one", "Unused counter", "Comment is wrong"]) assert.match(commands[0]!.text, new RegExp(title));
    const entry = useChangeReviewStore.getState().entries[key]!;
    assert.equal(entry.sentIds.length, 3);
  } finally {
    await act(async () => root.unmount());
    useChangeReviewStore.getState().clear(key);
  }
});

test("row 1754: /code-review is parsed as a desktop command and reaches only the window showing that project", async () => {
  const { parseReviewSlashCommand } = await import("../src/review/useReviewSlashCommands.js");
  const { addCodeReviewCommandListener, requestCodeReviewCommand } = await import("../src/lib/changeReviewCommand.js");
  assert.deepEqual(parseReviewSlashCommand("/code-review"), { name: "code-review" });
  assert.deepEqual(parseReviewSlashCommand("  /CODE-REVIEW  "), { name: "code-review" });
  assert.equal(parseReviewSlashCommand("/code-review now"), null);
  assert.equal(requestCodeReviewCommand("/w"), false, "nothing listens");
  const asked: string[] = [];
  const stop = addCodeReviewCommandListener((workspaceKey) => {
    asked.push(workspaceKey);
    return workspaceKey === "/w";
  });
  try {
    assert.equal(requestCodeReviewCommand("/other"), false);
    assert.equal(requestCodeReviewCommand("/w"), true);
    assert.deepEqual(asked, ["/other", "/w"]);
  } finally {
    stop();
  }
});
