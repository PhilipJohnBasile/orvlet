import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ManagedEngineStatus } from "@orvlet/shared/managed-engine-installs";
import { ManagedEnginesGroup } from "../src/settings/local-models/ManagedEnginesGroup.js";
import { ManagedEngineWebUiButton } from "../src/settings/local-models/ManagedEngineWebUiButton.js";

test("running native mistral.rs has no web UI action; reviewed llama.cpp UI remains available", () => {
  const render = (engine: ManagedEngineStatus["engine"]) => renderToStaticMarkup(<ManagedEngineWebUiButton
    controller={{ api: { openWebUi: async () => ({ url: "http://127.0.0.1" }) } } as never}
    engine={{ engine, name: engine, sourceUrl: "https://example.invalid", description: "fixture", revisions: [], needsModel: false, server: { state: "running", baseUrl: "http://127.0.0.1:8024" } }}
    onError={() => {}} />);
  assert.equal(render("mistralrs"), ""); assert.equal(render("rapid-mlx"), "");
  assert.match(render("llama.cpp"), /Open web UI/u);
});

test("managed group describes release-bundle recipes without claiming a local source build", () => {
  const html = renderToStaticMarkup(<ManagedEnginesGroup controller={{
    api: {}, status: { engines: [{ engine: "mistralrs", name: "Native mistral.rs", sourceUrl: "https://example.invalid", description: "Official release bundle", revisions: [{ tag: "v0.9.5", commit: "465191d0b0a7e2432d327b0de06204ab3f94d3a2" }], needsModel: true, server: { state: "stopped" } }] },
  } as never} />);
  assert.match(html, /Choose a release channel before checking for updates/u);
  assert.match(html, /Native mistral.rs/u);
  assert.doesNotMatch(html, /builds on this Mac/u);
});
