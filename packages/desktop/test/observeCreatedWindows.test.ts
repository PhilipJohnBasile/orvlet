import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { observeCreatedWindows } from "../src/main/observeCreatedWindows.js";

test("independent window observers share one app listener and detach in any order", () => {
  const app = new EventEmitter();
  const event = "browser-window-created";
  const ids: number[] = [];
  const record = (window: { id: number }) => ids.push(window.id);
  const first = observeCreatedWindows(app, record);
  const last = observeCreatedWindows(app, record);
  assert.equal(app.listenerCount(event), 1);
  app.emit(event, {}, { id: 1 });
  first();
  first();
  app.emit(event, {}, { id: 2 });
  last();
  assert.equal(app.listenerCount(event), 0);
  const again = observeCreatedWindows(app, record);
  last();
  app.emit(event, {}, { id: 3 });
  again();
  assert.equal(app.listenerCount(event), 0);
  assert.deepEqual(ids, [1, 1, 2, 3]);
});
