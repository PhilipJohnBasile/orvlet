// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/engineLoadProgress.test.tsx
// The Orvlet Engine card's load progress (specs/orvlet-engine-load-progress.md): a progress bar with
// the percentage ("about" when estimated), the eviction, Cancel load, and a terminal outcome line.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { OrvletEngineLoadProgress } from "@orvlet/shared/orvlet-engine";
import { EngineLoadProgress } from "../src/settings/local-models/EngineLoadProgress.js";
import { describeEngineLoad, formatBytes } from "../src/settings/local-models/orvletEngineShared.js";

const event = (phase: OrvletEngineLoadProgress["phase"], extra: Partial<OrvletEngineLoadProgress> = {}): OrvletEngineLoadProgress => ({
  loadId: "l", model: "mlx-community/Qwen3-0.6B-4bit", phase, at: 1, ...extra,
});

function markup(value: OrvletEngineLoadProgress, cancelling = false) {
  const view = describeEngineLoad(value);
  assert.ok(view);
  return renderToStaticMarkup(createElement(EngineLoadProgress, { view, cancelling, onCancel: () => {} }));
}

test("an active load shows a determinate bar, its estimate label, the eviction and Cancel load", () => {
  const html = markup(event("progress", { fraction: 0.3, estimated: true, evictedModel: "older-model" }));
  assert.match(html, /data-testid="orvlet-engine-load-progress"/u);
  assert.match(html, /Loading mlx-community\/Qwen3-0\.6B-4bit · about 30%/u);
  assert.match(html, /data-slot="progress"/u);
  assert.match(html, /width:30%/u);
  assert.match(html, /aria-valuenow="30"/u);
  assert.match(html, /data-state="loading"/u);
  assert.match(html, /Unloaded older-model to make room\./u);
  assert.match(html, /data-testid="orvlet-engine-cancel-load"/u);
  assert.match(html, /Cancel load/u);
  assert.doesNotMatch(html, /disabled=""/u);
  assert.match(markup(event("progress", { fraction: 0.3 }), true), /disabled=""/u, "Cancel load is disabled while cancelling");
});

test("before a value arrives the bar is indeterminate, and a finished load shows only its outcome", () => {
  const started = markup(event("started"));
  assert.match(started, /Loading mlx-community\/Qwen3-0\.6B-4bit…/u);
  assert.match(started, /animate-pulse/u);
  assert.match(started, /width:100%/u);
  assert.match(started, /data-state="indeterminate"/u);
  assert.doesNotMatch(started, /aria-valuenow=/u);
  const cancelled = markup(event("cancelled", { error: { code: "load_cancelled", message: "The model load was cancelled." } }));
  assert.match(cancelled, /data-testid="orvlet-engine-load-outcome"/u);
  assert.match(cancelled, /was cancelled\./u);
  assert.doesNotMatch(cancelled, /Cancel load/u);
  const failed = markup(event("failed", { error: { code: "resource_pressure", message: "Not enough memory." } }));
  assert.match(failed, /Loading mlx-community\/Qwen3-0\.6B-4bit failed\. Not enough memory\./u);
});

test("zero bytes render as 0 MB rather than 1 MB", () => {
  assert.equal(formatBytes(0), "0 MB");
  assert.equal(formatBytes(Number.NaN), "0 MB");
});
