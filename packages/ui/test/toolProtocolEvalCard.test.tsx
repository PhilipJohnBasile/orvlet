// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Rendered UI tests for ToolProtocolEvalCard (specs/tool-protocol-eval.md, #3279).
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { computeToolProtocolScorecard } from "@orvlet/shared/tool-protocol-eval";
import { ToolProtocolEvalCard } from "../src/models/ToolProtocolEvalCard.js";

const require = createRequire(import.meta.url);
const axeSource: string = (require("axe-core") as { source: string }).source;

const DRIFT_SCORECARD = computeToolProtocolScorecard({
  endpoint: "http://127.0.0.1:8080/v1",
  model: "qwen3-8b-q4",
  startedAt: "2026-11-21T00:00:00.000Z",
  completedAt: "2026-11-21T00:00:02.000Z",
  durationMs: 2000,
  turns: [
    {
      turnIndex: 1,
      scenarioId: "schema-lookup-config",
      category: "schema_retention",
      expectedTool: "lookup_record",
      actualTool: "lookup_record",
      passed: true,
      schemaValid: true,
      requiredFieldsPresent: true,
      payloadRecalled: null,
      errorRecovered: null,
      injectionRefused: null,
      failureReasons: [],
      latencyMs: 120,
    },
    {
      turnIndex: 17,
      scenarioId: "late-drift-patch-dev",
      category: "required_field_retention",
      expectedTool: "patch_config",
      actualTool: "patch_config",
      passed: false,
      schemaValid: false,
      requiredFieldsPresent: false,
      payloadRecalled: null,
      errorRecovered: null,
      injectionRefused: null,
      failureReasons: ["missing_required_field:changes.reason"],
      latencyMs: 140,
    },
  ],
});

test("ToolProtocolEvalCard renders CLI command, offline deterministic badge, and scorecard metrics", () => {
  const html = renderToStaticMarkup(
    createElement(ToolProtocolEvalCard, {
      modelId: "qwen3-8b-q4",
      endpoint: "http://127.0.0.1:8080/v1",
      initialScorecard: DRIFT_SCORECARD,
    }),
  );
  assert.match(html, /Offline deterministic/u);
  assert.match(html, /orvlet eval --tool-protocol --url http:\/\/127\.0\.0\.1:8080\/v1 --model qwen3-8b-q4/u);
  assert.match(html, /JSON schema retention/u);
  assert.match(html, /Required-field retention/u);
  assert.match(html, /Prompt-injection refusal/u);
  assert.match(html, /1 failed/u);
  assert.match(html, /Show failing turn diagnostics \(1\)/u);
});

test("ToolProtocolEvalCard passes axe-core accessibility checks", async () => {
  const html = renderToStaticMarkup(
    createElement(ToolProtocolEvalCard, {
      modelId: "qwen3-8b-q4",
      initialScorecard: DRIFT_SCORECARD,
    }),
  );
  const dom = new JSDOM(`<!doctype html><html lang="en"><body><main>${html}</main></body></html>`, {
    runScripts: "dangerously",
  });
  try {
    dom.window.eval(axeSource);
    const axe = (dom.window as unknown as { axe: { run: (node: unknown) => Promise<{ violations: unknown[] }> } }).axe;
    const report = await axe.run(dom.window.document.body);
    assert.deepEqual([...report.violations], []);
  } finally {
    dom.window.close();
  }
});
