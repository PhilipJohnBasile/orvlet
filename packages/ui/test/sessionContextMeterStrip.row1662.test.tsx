// specs/agent-profiles.md "Automatic compaction" (ledger row 1662): a read-only subagent session pane
// shows its context meter with the agent's automatic compaction threshold.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sessionContextMeterStrip.row1662.test.tsx
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { SessionContextMeterStrip } from "../src/v4/SessionContextMeterStrip.js";

const render = (usage: Parameters<typeof SessionContextMeterStrip>[0]["usage"]) =>
  renderToStaticMarkup(
    <OrvletIntlProvider>
      <SessionContextMeterStrip usage={usage} />
    </OrvletIntlProvider>,
  );

test("the strip shows the request size, the window and the agent's threshold", () => {
  const html = render({ usedTokens: 1_870, maxTokens: 131_072, autoCompactThresholdTokens: 1_000 });
  assert.match(html, /data-testid="session-context-meter-strip"/u);
  assert.match(html, /data-auto-compact-threshold-tokens="1000"/u);
  assert.match(html, /Context 1\.9K of 131K tokens \(1\.4%\) · compacts at 1K tokens/u);
});

test("without a threshold the strip shows the meter only; without usage it is absent", () => {
  assert.match(render({ usedTokens: 4_000, maxTokens: 65_536, autoCompactThresholdTokens: null }), /Context 4K of 66K tokens \(6\.1%\)<\/div>/u);
  assert.equal(render(null), "");
  assert.equal(render({ usedTokens: 0, maxTokens: 65_536, autoCompactThresholdTokens: 1_000 }), "");
});
