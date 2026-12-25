import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatEngineStatusLine } from "../src/settings/local-models/engineRuntimeShared.js";

describe("engine status line (row 2713)", () => {
  it("shows version, uptime and keep-alive", () => {
    assert.equal(formatEngineStatusLine({ idleUnloadSeconds: 900, uptimeSeconds: 7500 }, "0.1.0"), "Engine 0.1.0 · up 2h 5m · models unload after 15 min idle");
  });
  it("handles no limit and an older engine without uptime", () => {
    assert.equal(formatEngineStatusLine({ idleUnloadSeconds: 0 }), "models stay loaded");
  });
});
