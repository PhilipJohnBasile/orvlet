// specs/herd.md ("Cockpit", row 2490): the status protocol mapped to the cockpit's words.
import assert from "node:assert/strict";
import test from "node:test";
import { cockpitStatusLabel, cockpitStatusOf, type CockpitSession } from "../src/terminal/terminalCockpit.js";

test("the status protocol maps to idle, running, waiting for input, finished and failed", () => {
  assert.equal(cockpitStatusOf("idle"), "idle");
  assert.equal(cockpitStatusOf("working"), "running");
  assert.equal(cockpitStatusOf("blocked"), "waiting");
  assert.equal(cockpitStatusOf("done"), "finished");
  assert.equal(cockpitStatusOf("failed"), "failed");
  assert.equal(cockpitStatusOf(undefined), "unknown");
  assert.equal(cockpitStatusLabel("waiting"), "Waiting for input");
  assert.equal(cockpitStatusLabel("finished"), "Finished");
  assert.equal(cockpitStatusLabel("failed"), "Failed");
});

test("a cockpit row carries the window, terminal and agent identity needed to focus it", () => {
  const row: CockpitSession = {
    windowId: "win-a",
    sessionId: "s1",
    terminalId: "3",
    workspaceKey: "/project",
    label: "project 2",
    cwd: "/project",
    agent: "kiro",
    status: "waiting",
  };
  assert.equal(row.windowId, "win-a");
  assert.equal(row.terminalId, "3");
  assert.equal(row.status, "waiting");
});
