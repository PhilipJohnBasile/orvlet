import assert from "node:assert/strict";
import test from "node:test";
import { CRON_DEFAULT_GROUP_ID, OFF_PEAK_DEFAULT_GROUP_ID } from "@orvlet/shared";
import {
  persistSidebarTaskPreferences,
  readSidebarTaskPreferences,
  resolveSidebarTaskView,
} from "../src/lib/sidebarTaskPreferences.js";
import {
  SIDEBAR_SORT_MENU_OPTIONS,
  SIDEBAR_VIEW_MENU_OPTIONS,
  resolveSidebarViewMenuPresentation,
} from "../src/WorkspaceSidebar/sidebarViewMenu.js";
import { getTaskGroupDisplayTitle } from "../src/workspace-grouped-tasks/group-title.js";
import enUS from "../src/i18n/locales/en-US.js";

const messages = enUS as Record<string, string>;
const STORAGE_KEY = "orvlet-sidebar-task-preferences";

function memoryStorage(initial?: unknown) {
  const values = new Map<string, string>();
  if (initial !== undefined) {
    values.set(STORAGE_KEY, typeof initial === "string" ? initial : JSON.stringify(initial));
  }
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
}

test("stored organizeBy values map to the new views and unknown values fall back to Folders", () => {
  assert.equal(resolveSidebarTaskView({ organizeBy: "grouped" }), "collections");
  assert.equal(resolveSidebarTaskView({ organizeBy: "project" }), "folders");
  assert.equal(resolveSidebarTaskView({ organizeBy: "chronological" }), "timeline");
  assert.equal(resolveSidebarTaskView({ organizeBy: "toString" }), "folders");
  assert.equal(resolveSidebarTaskView({ organizeBy: 3 }), "folders");
  assert.equal(resolveSidebarTaskView({}), "folders");
  // A new view value wins over the legacy field.
  assert.equal(resolveSidebarTaskView({ view: "timeline", organizeBy: "grouped" }), "timeline");
  assert.equal(resolveSidebarTaskView({ view: "bogus", organizeBy: "grouped" }), "collections");

  assert.deepEqual(readSidebarTaskPreferences(memoryStorage({ organizeBy: "grouped", sortBy: "created" })), {
    view: "collections",
    sortBy: "created",
  });
  assert.deepEqual(readSidebarTaskPreferences(memoryStorage("{not json")), {
    view: "folders",
    sortBy: "updated",
  });
  assert.deepEqual(readSidebarTaskPreferences(memoryStorage()), { view: "folders", sortBy: "updated" });
});

test("persisted preferences keep the legacy organizeBy field for older builds", () => {
  const storage = memoryStorage({ organizeBy: "project", sortBy: "updated", unrelated: true });
  persistSidebarTaskPreferences({ view: "collections", sortBy: "created" }, storage);
  assert.deepEqual(JSON.parse(storage.values.get(STORAGE_KEY) ?? "{}"), {
    view: "collections",
    organizeBy: "grouped",
    sortBy: "created",
  });
  assert.deepEqual(readSidebarTaskPreferences(storage), { view: "collections", sortBy: "created" });
});

test("one View menu offers Folders, Collections and Timeline with Sort in every view", () => {
  assert.deepEqual(
    SIDEBAR_VIEW_MENU_OPTIONS.map((option) => [option.value, messages[option.labelId]]),
    [
      ["folders", "Folders"],
      ["collections", "Collections"],
      ["timeline", "Timeline"],
    ],
  );
  assert.deepEqual(
    SIDEBAR_SORT_MENU_OPTIONS.map((option) => messages[option.labelId]),
    ["Updated", "Created"],
  );
  const normal = resolveSidebarViewMenuPresentation({ archived: false });
  assert.equal(normal.showViewOptions, true);
  assert.equal(normal.showSortOptions, true);
  assert.equal(messages[normal.triggerLabelId], "View and sort");
  // Archived hides the View control and keeps Sort.
  const archived = resolveSidebarViewMenuPresentation({ archived: true });
  assert.equal(archived.showViewOptions, false);
  assert.equal(archived.showSortOptions, true);
  assert.equal(messages[archived.triggerLabelId], "Sort");
});

test("the interface says Collection, No project and Scheduled instead of Group", () => {
  assert.equal(messages["workspaceSidebar.conversationsSection"], "No project");
  assert.equal(messages["workspaceSidebar.collectionsSection"], "Collections");
  assert.equal(messages["taskGroup.newGroup"], "New collection");
  assert.equal(messages["taskGroup.moveToGroup"], "Move to collection…");
  assert.equal(messages["taskGroup.removeFromGroup"], "Remove from collection");
  assert.equal(messages["taskGroup.cronGroupName"], "Scheduled");
  assert.equal(messages["offPeak.sidebar.groupTitle"], "Idle-time tasks (legacy)");
  assert.equal(messages["workspaceSidebar.organizeGrouped"], undefined);
  assert.equal(messages["workspaceSidebar.organizeByProject"], undefined);
  assert.equal(messages["taskList.offPeakTaskLabel"], undefined);
  for (const [key, value] of Object.entries(messages)) {
    if (key.startsWith("taskGroup.") || key.startsWith("workspaceSidebar.")) {
      assert.doesNotMatch(value, /\bgroups?\b/i, key);
    }
  }
});

test("Scheduled and the legacy idle-time collection display their interface names", () => {
  const titles = { cron: "Scheduled", offPeak: "Idle-time tasks (legacy)" };
  assert.equal(getTaskGroupDisplayTitle({ id: CRON_DEFAULT_GROUP_ID, title: "cron" }, titles), "Scheduled");
  assert.equal(
    getTaskGroupDisplayTitle({ id: OFF_PEAK_DEFAULT_GROUP_ID, title: "off-peak" }, titles),
    "Idle-time tasks (legacy)",
  );
  // A user rename of the legacy collection wins.
  assert.equal(
    getTaskGroupDisplayTitle({ id: OFF_PEAK_DEFAULT_GROUP_ID, title: "Night jobs" }, titles),
    "Night jobs",
  );
  assert.equal(getTaskGroupDisplayTitle({ id: "task-group-1", title: "Release" }, titles), "Release");
});
