// Row 3057: the browser menu's local-server rows. A running script preview URL stays visible when
// port discovery is off; discovered ports appear only when it is on and never duplicate a script URL.
import assert from "node:assert/strict";
import test from "node:test";
import type { EnvironmentRunSnapshot } from "@orvlet/shared";
import { buildLocalServerRows } from "../src/browser-use/localServerRows.js";

const labels = {
  scriptLabel: (name: string) => `${name} (script)`,
  portLabel: (port: number, process: string) => `localhost:${port} — ${process}`,
};

function run(overrides: Partial<EnvironmentRunSnapshot> = {}): EnvironmentRunSnapshot {
  return {
    runId: "run-1",
    kind: "server",
    targetId: "dev",
    name: "Web",
    command: "vite",
    cwd: "/project",
    workspaceKey: "project",
    workspacePath: "/project",
    status: "running",
    exitCode: null,
    startedAt: 1,
    url: "http://localhost:5173",
    ...overrides,
  };
}

test("a running script preview URL is listed even when port discovery is off", () => {
  const state = buildLocalServerRows({
    runs: [run()],
    discovered: { enabled: false, servers: [] },
    ...labels,
  });
  assert.equal(state.enabled, false);
  assert.deepEqual(state.rows, [
    { key: "script:run-1", label: "Web (script)", url: "http://localhost:5173", kind: "script" },
  ]);
  assert.ok(state.rows.length > 0, "the menu shows the discovery-off note when script rows remain");
});

test("discovered ports are listed only when discovery is on and never duplicate a script URL", () => {
  const state = buildLocalServerRows({
    runs: [run()],
    discovered: {
      enabled: true,
      servers: [
        { url: "http://localhost:5173", pid: 10, port: 5173, process: "vite" },
        { url: "http://localhost:8787", pid: 11, port: 8787, process: "node" },
      ],
    },
    ...labels,
  });
  assert.equal(state.enabled, true);
  assert.deepEqual(
    state.rows.map((row) => [row.url, row.kind]),
    [
      ["http://localhost:5173", "script"],
      ["http://localhost:8787", "port"],
    ],
  );
});

test("non-running, non-server and URL-less runs are ignored", () => {
  const state = buildLocalServerRows({
    runs: [
      run({ runId: "setup", kind: "setup" }),
      run({ runId: "done", status: "succeeded" }),
      run({ runId: "no-url", url: undefined }),
    ],
    discovered: { enabled: true, servers: [] },
    ...labels,
  });
  assert.deepEqual(state.rows, []);
});
