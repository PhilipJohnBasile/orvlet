import assert from "node:assert/strict";
import test from "node:test";
import { schedulesSidebarEntryState } from "../src/v4/schedules/schedulesSidebarEntry.js";

test("entry is labelled Schedules and mirrors the active automations view", () => {
  assert.deepEqual(schedulesSidebarEntryState({ automationsActive: false }), { label: "Schedules", pressed: false });
  assert.equal(schedulesSidebarEntryState({ automationsActive: true }).pressed, true);
});
