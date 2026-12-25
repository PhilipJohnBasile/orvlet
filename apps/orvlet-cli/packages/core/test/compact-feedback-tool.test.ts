import assert from "node:assert/strict";
import test from "node:test";
import type { ModelToolContract } from "@orvlet/contracts";
import {
  COMPACT_PROFILE_TOOL_NAMES,
  MINIMAL_PROFILE_TOOL_NAMES,
  selectPromptProfileTools,
} from "../src/tool/prompt-profile-tools.ts";

const contract = (name: string): ModelToolContract => ({
  name,
  inputSchema: { type: "object", properties: {} },
});

test("Compact keeps the registered feedback draft tool without exposing other AppControl tools", () => {
  const registered = [
    contract("Read"),
    contract("app_draft_feedback_report"),
    contract("app_show_pane"),
  ];

  assert.ok(COMPACT_PROFILE_TOOL_NAMES.has("app_draft_feedback_report"));
  assert.deepEqual(
    selectPromptProfileTools(registered, { profile: "compact", planEnabled: false }).map(
      (tool) => tool.name,
    ),
    ["Read", "app_draft_feedback_report"],
  );
  assert.ok(!MINIMAL_PROFILE_TOOL_NAMES.has("app_draft_feedback_report"));
  assert.deepEqual(
    selectPromptProfileTools(registered, { profile: "minimal", planEnabled: false }).map(
      (tool) => tool.name,
    ),
    ["Read"],
  );
});

test("Compact never synthesizes the feedback tool when the Host did not register it", () => {
  const registered = [contract("Read"), contract("app_show_pane")];

  assert.deepEqual(
    selectPromptProfileTools(registered, { profile: "compact", planEnabled: false }).map(
      (tool) => tool.name,
    ),
    ["Read"],
  );
});
