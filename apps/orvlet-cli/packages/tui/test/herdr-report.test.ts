// herdr pane reporting (specs/herdr-integration.md, "Reporting into herdr").
import assert from "node:assert/strict";
import test from "node:test";
import { createHerdrReporter, herdrStateForTui } from "../src/herdr-report.ts";

const env = { HERDR_ENV: "1", HERDR_SOCKET_PATH: "/run/herdr.sock", HERDR_PANE_ID: "w1:p2" };

test("reporting is active only inside a valid herdr pane and can be turned off", () => {
  assert.equal(createHerdrReporter({ env: {} }), null);
  assert.equal(createHerdrReporter({ env: { ...env, HERDR_ENV: "0" } }), null);
  assert.equal(createHerdrReporter({ env: { ...env, HERDR_SOCKET_PATH: "relative.sock" } }), null);
  assert.equal(createHerdrReporter({ env: { ...env, HERDR_PANE_ID: "w1:p2; rm -rf" } }), null);
  assert.equal(createHerdrReporter({ env, preference: "off" }), null);
  assert.ok(createHerdrReporter({ env, send: () => undefined }));
});

test("only state changes are sent, with fixed messages, and release hands the pane back", () => {
  const sent: Array<{ path: string; request: { method: string; params: Record<string, unknown> } }> = [];
  const reporter = createHerdrReporter({ env, send: (path, line) => sent.push({ path, request: JSON.parse(line) }) })!;
  reporter.report("working");
  reporter.report("working");
  reporter.report("blocked");
  reporter.report("idle");
  reporter.release();
  reporter.release();
  assert.deepEqual(
    sent.map((entry) => [entry.request.method, entry.request.params.state ?? null]),
    [
      ["pane.report_agent", "working"],
      ["pane.report_agent", "blocked"],
      ["pane.report_agent", "idle"],
      ["pane.release_agent", null],
    ],
  );
  assert.ok(sent.every((entry) => entry.path === "/run/herdr.sock" && entry.request.params.pane_id === "w1:p2"));
  assert.ok(sent.every((entry) => entry.request.params.source === "orvlet" && entry.request.params.agent === "orvlet"));
  assert.equal(sent[1]?.request.params.message, "Orvlet needs your approval or answer");
});

test("the TUI reports working while busy, blocked while an approval waits, then idle", () => {
  assert.equal(herdrStateForTui({ busy: false, approvalsWaiting: 0, reportedBefore: false }), null, "nothing before the first turn");
  assert.equal(herdrStateForTui({ busy: true, approvalsWaiting: 0, reportedBefore: false }), "working");
  assert.equal(herdrStateForTui({ busy: true, approvalsWaiting: 1, reportedBefore: true }), "blocked");
  assert.equal(herdrStateForTui({ busy: false, approvalsWaiting: 0, reportedBefore: true }), "idle");
});
