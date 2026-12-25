// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/predictive-route-explanation.row1595.test.ts
// specs/predictive-router-and-harness-rows1594-1596.md, "Receipt in the task timeline": the
// predictive route marker carries a display copy of the stored receipt through the protocol row
// schema and shows it under a "Why this model" disclosure; other markers render as before.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { timelineMarkerPayloadSchema } from "../packages/shared/src/orvlet-protocol-v4/rows.ts";
import { taskRoutingMarkerLabel, type TaskRoutingMarker } from "../packages/ui/src/v4/taskRoutingMarkers.tsx";
import enUSTaskRouting from "../packages/ui/src/i18n/locales/en-US-task-routing.ts";

const messages = enUSTaskRouting as Record<string, string>;
const intl = {
  formatMessage: ({ id }: { id: string }, values: Record<string, string> = {}) =>
    (messages[id] ?? id).replace(/\{(\w+)\}/gu, (_, key: string) => values[key] ?? ""),
};
const options = {
  intl,
  modelLabel: (provider: string, model: string) => `${provider}/${model}`,
  modelSelectionView: null,
};
const explanation = [
  "Strategy balanced; coding task, low complexity; local only.",
  "1. ollama/qwen3.8:27b (chosen): score 1.1; coding quality 1; measured ttft 1725ms",
  "2. ollama/orvlet-test-qwen30b:latest: score 0.9; coding quality 1; history mean latency 9000ms (3 samples)",
];

test("the protocol row schema accepts a bounded explanation and rejects an oversized one", () => {
  const base = { type: "modelRouted", fromProvider: "ollama", fromModel: "a", toProvider: "ollama", toModel: "b", rule: "predictive" };
  assert.deepEqual(timelineMarkerPayloadSchema.parse({ ...base, explanation }).explanation, explanation);
  assert.equal(timelineMarkerPayloadSchema.parse(base).explanation, undefined);
  assert.throws(() => timelineMarkerPayloadSchema.parse({ ...base, explanation: Array.from({ length: 10 }, (_, i) => `${i}`) }));
  assert.throws(() => timelineMarkerPayloadSchema.parse({ ...base, explanation: ["x".repeat(301)] }));
});

test("a predictive marker with an explanation shows the route and a Why disclosure with every line", () => {
  const marker: TaskRoutingMarker = {
    type: "modelRouted",
    fromProvider: "ollama",
    fromModel: "orvlet-test-llama1b:latest",
    toProvider: "ollama",
    toModel: "qwen3.8:27b",
    rule: "predictive",
    explanation,
  };
  const html = renderToStaticMarkup(createElement(Fragment, null, taskRoutingMarkerLabel(marker, options)));
  assert.match(html, /Predictive route: ollama\/qwen3\.8:27b/u);
  assert.match(html, /data-testid="model-routed-explanation"/u);
  assert.match(html, /<summary[^>]*>Why this model<\/summary>/u);
  for (const line of explanation) assert.ok(html.includes(line.replace(/&/gu, "&amp;")), line);
});

test("markers without an explanation render exactly the plain label", () => {
  const marker: TaskRoutingMarker = {
    type: "modelRouted",
    fromProvider: "ollama",
    fromModel: "a",
    toProvider: "ollama",
    toModel: "b",
    rule: "adaptive",
  };
  assert.equal(taskRoutingMarkerLabel(marker, options), "Adaptive route: ollama/b");
});
