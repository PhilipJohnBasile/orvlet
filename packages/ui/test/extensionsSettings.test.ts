// Settings → Extensions presentation (specs/extensions.md).
import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletExtensionInfo } from "@orvlet/shared";
import {
  describeExtensionRegistrations,
  extensionEnableBlockedReason,
  extensionSwitchChecked,
  EXTENSION_STATUS_LABELS,
} from "../src/settings/extensionsModel.js";

function extension(overrides: Partial<OrvletExtensionInfo> = {}): OrvletExtensionInfo {
  return {
    id: "user:notes",
    name: "notes",
    source: "user",
    path: "/home/me/.orvlet/extensions/notes.ts",
    status: "loaded",
    enabled: true,
    allowToolInterception: false,
    tools: [],
    commands: [],
    events: [],
    contextProviders: [],
    errors: [],
    ...overrides,
  };
}

test("registrations are summarized in one line", () => {
  assert.equal(describeExtensionRegistrations(extension()), "Registers nothing.");
  assert.equal(
    describeExtensionRegistrations(
      extension({
        tools: [{ name: "search", modelName: "ext__notes__search", rating: "read", description: "Search." }],
        commands: [{ name: "standup", description: "Standup." }],
        events: ["tool_call"],
        contextProviders: ["codename"],
      }),
    ),
    "Tools: search (reads) · Commands: /standup · Events: tool_call · Context: codename",
  );
});

test("project extensions need folder trust; a changed one shows as off until enabled again", () => {
  const project = extension({ id: "project:notes", source: "project", status: "changed", enabled: true });
  assert.match(extensionEnableBlockedReason(project, false) ?? "", /Trust this folder/u);
  assert.equal(extensionEnableBlockedReason(project, true), null);
  assert.equal(extensionSwitchChecked(project), false);
  assert.equal(EXTENSION_STATUS_LABELS.changed, "Changed since you enabled it");
  assert.equal(extensionSwitchChecked(extension({ status: "off", enabled: false })), false);
  assert.equal(extensionSwitchChecked(extension()), true);
});
