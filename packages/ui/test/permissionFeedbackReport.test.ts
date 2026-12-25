// specs/agent-drafted-feedback-report-v153-row-1383.md: the normal approval names the local draft.
import assert from "node:assert/strict";
import test from "node:test";
import { appControlToolGroup } from "@orvlet/shared";
import enUS from "../src/i18n/locales/en-US.js";
import {
  describePermissionRequest,
  formatPermissionSummary,
  formatPermissionTitle,
} from "../src/lib/permissionPresentation.js";

const messages: Record<string, string> = enUS;
function format({ id }: { id: string }, values?: Record<string, string | number>): string {
  const template = messages[id];
  assert.ok(template, `missing English message ${id}`);
  return Object.entries(values ?? {}).reduce(
    (text, [key, value]) => text.replaceAll(`{${key}}`, String(value)),
    template,
  );
}

function describe(input: unknown) {
  return describePermissionRequest({ toolName: "app_draft_feedback_report", input });
}

test("the feedback approval names the local redacted draft and the external-action boundary", () => {
  const presentation = describe({
    title: "Three project documents could not be read",
    body: "Report details",
  });
  assert.equal(presentation.category, "appControl");
  assert.equal(appControlToolGroup("app_draft_feedback_report"), "view");
  assert.equal(presentation.highRisk, undefined);
  assert.equal(
    formatPermissionTitle(presentation, format),
    "Allow Orvlet's agent to open a feedback draft for your review?",
  );
  assert.equal(format(presentation.action), "Review a local feedback draft");
  assert.equal(
    format(presentation.risk),
    "Opens this task's local Feedback dialog with a redacted draft for you to review. This does not open a browser or submit the report.",
  );
  assert.deepEqual(
    presentation.targets.map((entry) => [format(entry.label), entry.kind, entry.value]),
    [["Draft title", "text", "Three project documents could not be read"]],
  );
  assert.equal(
    formatPermissionSummary(presentation, format),
    "Review a local feedback draft: Three project documents could not be read",
  );
  assert.equal(presentation.code, undefined);
  assert.equal(presentation.stepDescription, undefined);
  assert.doesNotMatch(JSON.stringify(presentation), /Report details/u);
});

test("the card and notification subject redact secrets, email and home paths before clipping", () => {
  const secret = "sk-proj-abcdefghijklmnopqrstuvwxyz012345";
  const title = `${"x".repeat(280)} ${secret} alice@example.com /Users/alice/private/report`;
  const presentation = describe({
    title,
    body: "Private description must stay in the Feedback preview",
  });
  assert.equal(presentation.targets.length, 1);
  assert.ok(presentation.targets[0]!.value.length <= 300);
  assert.match(presentation.targets[0]!.value, /…$/u);
  assert.doesNotMatch(JSON.stringify(presentation), /sk-proj|alice|\/Users\/|Private description/u);
  assert.doesNotMatch(formatPermissionSummary(presentation, format), /sk-proj|alice|\/Users\//u);
  const short = describe({ title: `${secret} alice@example.com /Users/alice/private/report` });
  assert.doesNotMatch(short.targets[0]!.value, /sk-proj|alice|\/Users\//u);
});

for (const input of [null, {}, { title: "  " }, { title: 123 }, "not an object"]) {
  test(`a missing or malformed feedback title keeps a specific subject: ${JSON.stringify(input)}`, () => {
    const presentation = describe(input);
    assert.equal(presentation.targets[0]?.value, "Feedback draft for this task");
    assert.match(formatPermissionTitle(presentation, format), /feedback draft/u);
    assert.match(format(presentation.risk), /redacted draft/u);
    assert.equal(presentation.code, undefined);
  });
}

test("existing read, view, task and setting approval actions keep their presentation", () => {
  const cases = [
    [
      "app_list_tasks",
      {},
      "Allow Orvlet's agent to read Orvlet's tasks or settings?",
      "Read Orvlet's tasks or settings",
    ],
    [
      "app_get_settings",
      {},
      "Allow Orvlet's agent to read Orvlet's tasks or settings?",
      "Read Orvlet's tasks or settings",
    ],
    [
      "app_show_pane",
      { pane: "diff" },
      "Allow Orvlet's agent to show the diff pane?",
      "Show a pane",
    ],
    [
      "app_open_file",
      { path: "src/main.ts" },
      "Allow Orvlet's agent to open a file in the side pane?",
      "Open a file",
    ],
    [
      "app_create_task",
      { project: "Example", title: "Review" },
      "Allow Orvlet's agent to open a new task in Example?",
      "Open a new task",
    ],
    [
      "app_change_setting",
      { key: "theme", value: "dark" },
      "Allow Orvlet's agent to change the theme to dark?",
      "Change a setting",
    ],
  ] as const;
  for (const [toolName, input, title, action] of cases) {
    const presentation = describePermissionRequest({ toolName, input });
    assert.equal(formatPermissionTitle(presentation, format), title);
    assert.equal(format(presentation.action), action);
    assert.doesNotMatch(format(presentation.risk), /feedback/iu);
  }
  assert.equal(
    messages["permission.option.allowAppControlViewInProject"],
    "Always allow the agent to change this window's view in this project",
  );
});
