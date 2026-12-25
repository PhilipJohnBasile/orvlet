import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ManagedEngineStatus } from "@orvlet/shared/managed-engine-installs";
import { ManagedEnginesGroup } from "../src/settings/local-models/ManagedEnginesGroup.js";
import { ManagedEngineWebUiButton } from "../src/settings/local-models/ManagedEngineWebUiButton.js";

test("running native mlx-serve has no web UI action; reviewed llama.cpp UI remains available", () => {
  const render = (engine: ManagedEngineStatus["engine"]) => renderToStaticMarkup(<ManagedEngineWebUiButton
    controller={{ api: { openWebUi: async () => ({ url: "http://127.0.0.1" }) } } as never}
    engine={{ engine, name: engine, sourceUrl: "https://example.invalid", description: "fixture", revisions: [], needsModel: false, server: { state: "running", baseUrl: "http://127.0.0.1:8024" } }}
    onError={() => {}} />);
  assert.equal(render("mlx-serve"), ""); assert.equal(render("rapid-mlx"), "");
  assert.match(render("llama.cpp"), /Open web UI/u);
});

test("managed group describes release-bundle recipes without claiming a local source build", () => {
  const html = renderToStaticMarkup(<ManagedEnginesGroup controller={{
    api: {}, status: { engines: [{ engine: "mlx-serve", name: "Native mlx-serve", sourceUrl: "https://example.invalid", description: "Official release bundle", revisions: [{ tag: "v26.11.2", commit: "4e231ceebe63308cc038117d40b9f9b64bd0372e" }], needsModel: true, server: { state: "stopped" } }] },
  } as never} />);
  assert.match(html, /Engines Orvlet installs and manages from reviewed upstream revisions/u);
  assert.match(html, /Native mlx-serve/u);
  assert.doesNotMatch(html, /builds on this Mac/u);
});
