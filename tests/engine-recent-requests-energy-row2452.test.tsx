// Row 2452: the Engine monitor's Recent requests shows the measured decode, the model's GPU power
// cap and the sampled energy per output token.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/engine-recent-requests-energy-row2452.test.tsx
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { OrvletIntlProvider } from "../packages/ui/src/i18n/IntlProvider.tsx";
import { EngineRecentRequestsCard } from "../packages/ui/src/settings/model-library/EngineRecentRequestsCard.tsx";

type Snapshot = NonNullable<import("@orvlet/services").OrvletEngineMonitorView["snapshot"]>;

const snapshot = {
  metrics: {
    startedAt: 0,
    uptimeSeconds: 10,
    totals: {
      requests: 1, completed: 1, rejected: 0, failed: 0, cancelled: 0, generationRequests: 1,
      promptTokens: 29, cachedPromptTokens: 0, outputTokens: 192, promptCacheHits: 0, promptCacheReuseRatio: 0,
    },
    live: { generating: false, outputTokens: 192 },
    recent: [{
      id: "00000000-0000-4000-8000-000000000000",
      time: 1_800_000_000,
      method: "POST",
      route: "/v1/chat/completions",
      model: "library/models/Qwen3.8-27B",
      status: 200,
      outcome: "completed",
      promptTokens: 29,
      cachedPromptTokens: 0,
      outputTokens: 192,
      queueMilliseconds: 1,
      timeToFirstTokenMilliseconds: 162,
      generationTokensPerSecond: 15.4,
      durationMilliseconds: 12_550,
      gpuPowerLimitWatts: 10,
      gpuPowerWatts: 11.3,
      energyPerTokenMillijoules: 729.6,
    }],
  },
  requestFlow: { armed: false, measuring: false },
} as unknown as Snapshot;

test("row 2452: Recent requests shows the cap, the sampled GPU power and energy per token", () => {
  const html = renderToStaticMarkup(
    <OrvletIntlProvider>
      <EngineRecentRequestsCard service={{} as never} snapshot={snapshot} running onChanged={() => undefined} />
    </OrvletIntlProvider>,
  );
  assert.match(html, /cap 10 W/u);
  assert.match(html, /729\.6 mJ\/token/u);
  assert.match(html, /11\.3 W GPU/u);
  assert.match(html, /15\.4 tok\/s/u);
});
