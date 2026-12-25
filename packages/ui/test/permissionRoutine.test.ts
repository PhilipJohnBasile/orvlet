// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/permissionRoutine.test.ts
// Routine approvals (specs/routines.md, "The approval shows exactly what will be written"): the
// permission panel lists every step with its number and all its fields, marks kept values as saved
// to a project file, shows withheld and refused steps with their reason and the overwrite notice.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { PermissionDialog } from "../src/PermissionDialog.js";
import { describePermissionRequest } from "../src/lib/permissionPresentation.js";

const CODE = "await tab.goto('https://example.com/orders');\nawait tab.locator('#status').click();";

const SAVE_INPUT = {
  name: "check-order",
  description: "Checks the order.",
  overwrites: true,
  step_details: [
    { number: 1, recorded_step: 2, tool: "mcp__node_repl__js", fields: [{ name: "code", value: CODE }], status: "kept" },
    { number: 2, recorded_step: 4, tool: "computer_use_type_text", fields: [{ name: "app", value: "Notes" }, { name: "text", value: "Order 42 shipped" }], status: "kept" },
    { number: 3, recorded_step: 5, tool: "computer_use_type_text", fields: [{ name: "app", value: "Safari" }], status: "refused", reason: "the window has a password field; typed text" },
    {
      number: 4,
      recorded_step: 6,
      tool: "mcp__node_repl__js",
      fields: [{ name: "code", value: "await tab.goto('https://example.com/a?token=[redacted]'); await tab.click('#submit'); await tab.fill(\"[withheld]\", \"[withheld]\")" }],
      status: "withheld",
      reason: "browser code with values",
      literals: [
        { status: "redacted", text: "https://example.com/a?token=[redacted] passed to goto() (token values redacted)" },
        { status: "kept", text: "'#submit' passed to click()" },
        { status: "withheld", text: "a string passed to fill()" },
        { status: "withheld", text: "a string passed to fill()" },
      ],
    },
  ],
};

function renderDialog(toolName: string, rawInput: unknown): Document {
  const markup = renderToStaticMarkup(
    createElement(
      OrvletIntlProvider,
      null,
      createElement(PermissionDialog, {
        request: {
          type: "permission_request",
          taskId: "task-1",
          traceId: "trace-1" as never,
          requestId: "request-1",
          description: "A model-written description that must not replace the steps",
          kind: "other",
          title: toolName,
          options: [
            { optionId: "allow", kind: "allow_once", name: "Allow" },
            { optionId: "deny", kind: "reject_once", name: "Deny" },
          ],
          raw: { toolName, rawInput },
        },
        onRespond: () => {},
        workspacePath: "/tmp/project",
      }),
    ),
  );
  return new JSDOM(markup).window.document;
}

test("the SaveRoutine approval shows every step in full, kept values, refusals and the overwrite", () => {
  const presentation = describePermissionRequest({ toolName: "SaveRoutine", input: SAVE_INPUT });
  assert.equal(presentation.category, "routine");
  assert.equal(presentation.routine?.steps.length, 4);

  const document = renderDialog("SaveRoutine", SAVE_INPUT);
  const panel = document.querySelector("[data-testid='permission-routine']");
  assert.ok(panel, "the routine steps are rendered");
  const text = panel.textContent ?? "";
  const steps = [...panel.querySelectorAll("[data-routine-step]")];
  assert.deepEqual(steps.map((step) => step.getAttribute("data-routine-step")), ["1", "2", "3", "4"]);
  assert.match(steps[0]!.textContent ?? "", /Step 1 \(recorded step 2\)/u);
  // The full code, both lines, and the kept typed text are visible.
  const codeBlock = [...steps[0]!.querySelectorAll("pre")].map((pre) => pre.textContent).join("\n");
  assert.equal(codeBlock, CODE);
  assert.match(steps[1]!.textContent ?? "", /Order 42 shipped/u);
  assert.match(steps[1]!.textContent ?? "", /typed value kept: saved to a project file/u);
  assert.equal(steps[1]!.getAttribute("data-routine-status"), "kept");
  // Refused and withheld steps say why.
  assert.match(steps[2]!.textContent ?? "", /not kept; saved without its value/u);
  assert.match(steps[2]!.textContent ?? "", /the window has a password field/u);
  assert.match(steps[3]!.textContent ?? "", /browser code with values/u);
  // Which literals were kept and which were withheld.
  const literals = [...steps[3]!.querySelectorAll("[data-literal-status]")].map((item) => [item.getAttribute("data-literal-status"), item.textContent]);
  assert.deepEqual(literals, [
    ["redacted", "Kept, tokens redacted: https://example.com/a?token=[redacted] passed to goto() (token values redacted)"],
    ["kept", "Kept: '#submit' passed to click()"],
    ["withheld", "Withheld: a string passed to fill()"],
    ["withheld", "Withheld: a string passed to fill()"],
  ]);
  assert.match(text, /A routine named check-order already exists in this project and will be replaced\./u);
  assert.match(text, /may be committed and shared/u);
  const title = document.querySelector("section[data-testid='permission-panel']")?.textContent ?? "";
  assert.match(title, /Save the routine check-order to this project\?/u);
});

test("the RunRoutine approval shows each step from from_step on, and where it stops for the user", () => {
  const document = renderDialog("RunRoutine", {
    name: "check-order",
    from_step: 3,
    step_details: [
      { number: 3, tool: "computer_use_type_text", fields: [{ name: "app", value: "Safari" }], status: "withheld", reason: "typed text" },
      { number: 4, tool: "mcp__node_repl__js", fields: [{ name: "code", value: "await tab.goBack()" }], status: "saved" },
    ],
  });
  const panel = document.querySelector("[data-testid='permission-routine']");
  assert.ok(panel);
  const steps = [...panel.querySelectorAll("[data-routine-step]")];
  assert.deepEqual(steps.map((step) => step.getAttribute("data-routine-step")), ["3", "4"]);
  assert.match(steps[0]!.textContent ?? "", /Step 3.*stops here for you/su);
  assert.match(steps[1]!.textContent ?? "", /await tab\.goBack\(\)/u);
  assert.equal(document.querySelector("[data-testid='permission-routine-overwrite']"), null);
});
