// Acceptance against a real herdr server (specs/herdr-integration.md). Opt in with the socket of a
// running herdr whose state may be changed (an isolated XDG_CONFIG_HOME is recommended):
//   ORVLET_REAL_HERDR_SOCKET=<path>/herdr.sock pnpm exec tsx --test tests/herdr-real.manual.ts
import assert from "node:assert/strict";
import test from "node:test";
import { createHerdrReporter, sendHerdrLine } from "../apps/orvlet-cli/packages/tui/src/herdr-report.ts";
import { checkHerdrSocket } from "../packages/services/src/herd/adapters/herdrDiscovery.ts";
import { connectHerdrSocket } from "../packages/services/src/herd/adapters/herdrSocketClient.ts";
import {
  createHerdrPaneActions,
  HerdrConnector,
  readHerdrSnapshot,
  type HerdrWatchState,
} from "../packages/services/src/herd/app/herdrConnector.ts";
import type { HerdrPorts } from "../packages/services/src/herd/app/ports.ts";

const socketPath = process.env.ORVLET_REAL_HERDR_SOCKET;

const ports: HerdrPorts = {
  listCandidates: async () => [],
  checkSocket: (path) => checkHerdrSocket(path),
  connect: (path) => connectHerdrSocket(path),
  setTimeout: (callback, ms) => {
    const timer = setTimeout(callback, ms);
    return { cancel: () => clearTimeout(timer) };
  },
};

async function until<T>(read: () => T | undefined, what: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test("Orvlet reads, drives and follows a real herdr server", { skip: !socketPath, timeout: 120_000 }, async () => {
  const path = socketPath!;
  assert.deepEqual(await checkHerdrSocket(path), { ok: true });
  const connection = await connectHerdrSocket(path);
  const pong = await connection.request("ping");
  assert.equal(pong.type, "pong");
  const panes = await readHerdrSnapshot(connection, { session: "default", socketPath: path });
  connection.close();
  assert.ok(panes.length > 0, "herdr has at least one pane");
  const pane = panes[0]!;

  const actions = createHerdrPaneActions(ports);
  const marker = `orvlet-herdr-${Date.now()}`;
  await actions.sendText(path, pane.paneId, `echo ${marker}\n`);
  let read = "";
  for (let attempt = 0; attempt < 40; attempt += 1) {
    read = await actions.readPane(path, pane.paneId, 50);
    if (read.split(marker).length > 2) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  assert.ok(read.split(marker).length > 2, `the pane shows the command and its output:\n${read}`);
  await actions.focusPane(path, pane.paneId);

  const connector = new HerdrConnector(ports, { session: "default", socketPath: path });
  const states: HerdrWatchState[] = [];
  const dispose = connector.watch((state) => states.push(state));
  try {
    await until(() => (states.at(-1)?.status === "live" ? true : undefined), "live view");
    // herdr applies a report from a source that is not the pane's foreground program only briefly,
    // then its own detection takes over again, so every status seen is recorded.
    const seen: string[] = [];
    let observed = 0;
    const record = () => {
      for (const state of states.slice(observed)) {
        if (state.status !== "live") continue;
        const status = state.panes.find((entry) => entry.paneId === pane.paneId)?.status;
        if (status && seen.at(-1) !== status) seen.push(status);
      }
      observed = states.length;
    };
    const sawStatus = (status: string) => () => {
      record();
      return seen.includes(status) ? true : undefined;
    };
    const reporter = createHerdrReporter({
      env: { HERDR_ENV: "1", HERDR_SOCKET_PATH: path, HERDR_PANE_ID: pane.paneId },
      send: sendHerdrLine,
    });
    assert.ok(reporter);
    reporter.report("working");
    await until(sawStatus("working"), "working");
    reporter.report("blocked");
    await until(sawStatus("blocked"), "blocked");
    reporter.report("idle");
    await until(() => (sawStatus("idle")() ?? sawStatus("done")()), "done or idle");
    reporter.release();
  } finally {
    dispose();
  }
});
