import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ManagedEngineStatus } from "@orvlet/shared/managed-engine-installs";
import { ManagedEngineWebUiButton } from "../src/settings/local-models/ManagedEngineWebUiButton.js";

test("running headless vLLM Metal has no web UI action; reviewed llama.cpp UI remains available", () => {
  const render = (engine: ManagedEngineStatus["engine"]) => renderToStaticMarkup(<ManagedEngineWebUiButton
    controller={{ api: { openWebUi: async () => ({ url: "http://127.0.0.1" }) } } as never}
    engine={{ engine, name: engine, sourceUrl: "https://example.invalid", description: "fixture", revisions: [], needsModel: false, server: { state: "running", baseUrl: "http://127.0.0.1:8024" } }}
    onError={() => {}} />);
  assert.equal(render("vllm-metal"), ""); assert.equal(render("rapid-mlx"), "");
  assert.match(render("llama.cpp"), /Open web UI/u);
});
