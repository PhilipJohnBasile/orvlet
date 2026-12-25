// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/interruptedTurnBanner.test.ts
// The Interrupted banner (specs/interrupted-turns.md): changed files with Restore files behind a
// confirmation, Undo restore after a restore, and the last output of unknown-outcome commands.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { TurnInterruptionSnapshotState } from "@orvlet/shared/orvlet-protocol-v4";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { InterruptedTurnBanner } from "../src/v4/InterruptedTurnBanner.js";

const base: TurnInterruptionSnapshotState = {
  anchorMessageId: "msg_1",
  reason: "ended",
  interruptedAt: 1,
  unknownToolCalls: [{ toolCallId: "call_1", toolName: "Bash", title: "npm test", outputTail: "PASS a.test.ts\nFAIL b.test.ts" }],
  pendingModelStep: false,
};

function render(interruption: TurnInterruptionSnapshotState, restore = true): string {
  return renderToStaticMarkup(
    createElement(
      OrvletIntlProvider,
      null,
      createElement(InterruptedTurnBanner, {
        interruption,
        busy: false,
        onResume: () => undefined,
        onDiscard: () => undefined,
        ...(restore ? { onRestoreFiles: () => undefined } : {}),
      }),
    ),
  );
}

test("changed files are counted and listed, with Restore files", () => {
  const html = render({
    ...base,
    files: { takenAt: 1, late: false, changedCount: 2, changedPaths: ["src/a.ts", "created.txt"] },
  });
  assert.match(html, /2 file\(s\) changed since this turn started\./u);
  assert.match(html, /data-testid="interrupted-turn-restore-files"/u);
  assert.match(html, /src\/a\.ts/u);
  assert.doesNotMatch(html, /Undo restore/u);
  assert.doesNotMatch(html, /taken after/u);
});

test("after a restore the banner offers Undo restore; a late snapshot says so", () => {
  const html = render({
    ...base,
    files: { takenAt: 1, late: true, changedCount: 0, changedPaths: [], restoredAt: 5 },
  });
  assert.match(html, /The files were restored to how they were when this turn started\./u);
  assert.match(html, /data-testid="interrupted-turn-undo-restore"/u);
  assert.match(html, /taken after the turn&#x27;s first tool call started/u);
  assert.doesNotMatch(html, /data-testid="interrupted-turn-restore-files"/u);
});

test("the last output of an unknown-outcome command is shown on demand; read-only panes get no restore", () => {
  const html = render({ ...base, files: { takenAt: 1, late: false, changedCount: 1, changedPaths: ["a"] } }, false);
  assert.match(html, /Show last output/u);
  assert.match(html, /FAIL b\.test\.ts/u);
  assert.doesNotMatch(html, /interrupted-turn-files/u);
});

test("row 3107: the failure detail names the external agent's limit and reset time in the banner", () => {
  const detail = "Row3107 Claude peer: 5-hour limit reached ∙ resets 5pm (America/New_York)";
  const html = render({ ...base, unknownToolCalls: [], failureDetail: detail });
  assert.match(html, /data-testid="interrupted-turn-failure-detail"/u);
  assert.match(html, /5-hour limit reached ∙ resets 5pm \(America\/New_York\)/u);
  // Without a detail the banner is unchanged.
  assert.doesNotMatch(render({ ...base }), /interrupted-turn-failure-detail/u);
});

test("the terminal receipt shows each tab's recent text and never a run or restore control", () => {
  const html = render(
    {
      ...base,
      unknownToolCalls: [],
      terminals: {
        capturedAt: 7,
        tabs: [
          { terminalId: "t1", label: "Build terminal", outputTail: "$ pnpm build\nerror TS2304", truncated: true },
          { terminalId: "t2", label: "Terminal 2", outputTail: "ready", truncated: false },
        ],
      },
    },
    false,
  );
  assert.match(html, /data-testid="interrupted-turn-terminals"/u);
  assert.match(html, /Build terminal/u);
  assert.match(html, /error TS2304/u);
  assert.match(html, /earlier output not shown/u);
  assert.equal(html.match(/data-testid="interrupted-turn-terminal-output"/gu)?.length, 2);
  assert.doesNotMatch(html, /<button[^>]*>[^<]*(Run|Restore terminal)/u);
  assert.doesNotMatch(render({ ...base }), /interrupted-turn-terminals/u);
});
