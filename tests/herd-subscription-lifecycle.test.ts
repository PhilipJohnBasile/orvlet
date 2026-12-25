// Herd subscriptions (specs/herd.md): connection closure wins over synchronous watch admission.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import test from "node:test";
import { createHerdSocketSubscriptions } from "../packages/services/src/herd/adapters/herdSocketSubscriptions.ts";
import type { HerdSocketBackend } from "../packages/services/src/herd/app/ports.ts";
import type { OrvletPaneView } from "../packages/services/src/herd/app/paneStatusTracker.ts";
import { createHerdIdMap } from "../packages/services/src/herd/domain/herdIds.ts";

function fixture() {
  const transport = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableLength: 0,
    writes: [] as string[],
    write(line: string) {
      this.writes.push(line);
      return true;
    },
    end() {
      this.destroyed = true;
    },
  });
  const pane: OrvletPaneView = {
    terminalId: "3",
    workspaceKey: "/work/api",
    cwd: "/work/api",
    agent: "claude",
    status: "working",
    title: null,
  };
  let releases = 0;
  let stops = 0;
  let onPanes: ((panes: OrvletPaneView[]) => void) | undefined;
  const backend: HerdSocketBackend = {
    ids: createHerdIdMap(),
    panes: async () => [pane],
    read: async () => "",
    send: async () => undefined,
    report: () => undefined,
    release: () => undefined,
    watch: (listener) => {
      onPanes = listener;
      return () => {
        stops += 1;
      };
    },
  };
  const subscriptions = createHerdSocketSubscriptions({
    socket: transport as unknown as Socket,
    backend,
    ids: backend.ids,
    write: (value) => {
      transport.write(`${JSON.stringify(value)}\n`);
    },
    reserveSubscriber: () => () => {
      releases += 1;
    },
  });
  return {
    backend,
    transport,
    pane,
    subscriptions,
    get releases() {
      return releases;
    },
    get stops() {
      return stops;
    },
    deliver(status: OrvletPaneView["status"]) {
      onPanes?.([{ ...pane, status }]);
    },
  };
}

const params = { subscriptions: [{ type: "pane.agent_status_changed" }] };

test("close during watch admission disposes the returned watcher exactly once", async () => {
  const f = fixture();
  const watch = f.backend.watch;
  f.backend.watch = (listener) => {
    const stop = watch(listener);
    f.transport.emit("close");
    return stop;
  };
  let acknowledge: (() => void) | undefined;
  await f.subscriptions.subscribe(params, "sub", (callback) => {
    acknowledge = callback;
  });
  assert.equal(f.stops, 1, "a watcher assigned after close must still be stopped");
  assert.equal(f.releases, 1);
  acknowledge?.();
  f.deliver("blocked");
  f.subscriptions.close();
  assert.equal(f.stops, 1);
  assert.equal(f.releases, 1);
  assert.deepEqual(f.transport.writes, []);
});

test("error during watch admission drops buffered events and closes admission before cleanup", async () => {
  const f = fixture();
  const watch = f.backend.watch;
  f.backend.watch = (listener) => {
    const stop = watch(listener);
    listener([{ ...f.pane, status: "blocked" }]);
    f.transport.emit("error", new Error("closed"));
    return stop;
  };
  let acknowledge: (() => void) | undefined;
  await f.subscriptions.subscribe(params, "sub", (callback) => {
    acknowledge = callback;
  });
  assert.equal(f.stops, 1);
  acknowledge?.();
  assert.deepEqual(
    f.transport.writes,
    [],
    "queued pre-acknowledgement events cannot outlive their connection",
  );
  assert.equal(f.releases, 1);
});

test("close after successful watch admission rejects late callbacks and releases only once", async () => {
  const f = fixture();
  let acknowledge!: () => void;
  await f.subscriptions.subscribe(params, "sub", (callback) => {
    acknowledge = callback;
  });
  acknowledge();
  f.transport.emit("close");
  f.deliver("blocked");
  f.transport.emit("error", new Error("also closed"));
  assert.equal(f.stops, 1);
  assert.equal(f.releases, 1);
  assert.deepEqual(f.transport.writes, []);
});
