// Accessibility of the wave 5 and 6 settings pieces and the Automations missed-run notice
// (specs/keyboard-navigation.md "Screen readers", specs/scheduled-tasks.md "Interface",
// specs/mcp-server-mode.md "Part 2"): axe-core against rendered markup plus the names, roles and
// focus affordances axe cannot judge from static markup.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/wave7Accessibility.test.ts
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import type { OrvletMcpInspectResult } from "@orvlet/shared";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { AutomationMissedNotice, formatAutomationMissedText } from "../src/settings/AutomationCatchUpFields.js";
import { McpInspectorTabs } from "../src/settings/McpInspectorDialog.js";
import { SubagentTaskProfileFields } from "../src/settings/SubagentTaskProfileFields.js";

const require = createRequire(import.meta.url);
const axeSource: string = (require("axe-core") as { source: string }).source;

async function axeProblems(markup: string): Promise<string[]> {
  const dom = new JSDOM(
    `<!doctype html><html lang="en"><head><title>Test</title></head><body><main>${markup}</main></body></html>`,
    { runScripts: "outside-only", pretendToBeVisual: true },
  );
  try {
    dom.window.eval(axeSource);
    const axe = (dom.window as unknown as {
      axe: { run: (context: unknown, options: unknown) => Promise<{ violations: { id: string; nodes: { html: string }[] }[] }> };
    }).axe;
    const result = await axe.run(dom.window.document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"] },
      rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
    });
    return result.violations.map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.html).join(" | ")}`);
  } finally {
    dom.window.close();
  }
}

function render(element: ReactElement): string {
  return renderToStaticMarkup(createElement(OrvletIntlProvider, null, element));
}

function dom(markup: string): Document {
  return new JSDOM(`<!doctype html><body>${markup}</body>`).window.document;
}

test("the list card's compact missed notice names the missed time and its two buttons", async () => {
  const missedRunAt = new Date(2026, 8, 26, 11, 0).getTime();
  const markup = render(
    createElement(AutomationMissedNotice, { compact: true, missedRunAt, onRunNow: () => {}, onDismiss: () => {} }),
  );
  const document = dom(markup);
  const group = document.querySelector("[data-testid=automation-missed-notice]")!;
  assert.equal(group.getAttribute("role"), "group");
  assert.equal(group.getAttribute("aria-label"), formatAutomationMissedText(missedRunAt));
  assert.match(group.textContent ?? "", /^Missed at /u);
  assert.deepEqual(
    [...group.querySelectorAll("button")].map((button) => [button.textContent, button.getAttribute("type")]),
    [["Run now", "button"], ["Dismiss", "button"]],
  );
  const problems = await axeProblems(markup);
  assert.equal(problems.length, 0, problems.join("\n"));
  assert.equal(render(createElement(AutomationMissedNotice, { missedRunAt: undefined })), "");
});

test("the MCP inspector's tab list is named, schema blocks are focusable named regions, headings nest", async () => {
  const data: OrvletMcpInspectResult = {
    serverName: "notes",
    tools: [
      {
        name: "search_notes",
        description: "Search the notes.",
        inputSchema: { type: "object", properties: { query: { type: "string" } } },
        annotations: { readOnlyHint: true },
      },
    ],
    resources: [],
    resourceTemplates: [],
    prompts: [],
    capabilities: { resources: false, prompts: false },
    errors: [],
  };
  const markup = `<div role="dialog" aria-label="Inspect notes"><h2>Inspect notes</h2>${render(
    createElement(McpInspectorTabs, {
      data,
      target: { serverName: "notes", workspacePath: "/w" },
      service: {} as never,
    }),
  )}</div>`;
  const document = dom(markup);
  const tablist = document.querySelector("[role=tablist]")!;
  assert.equal(tablist.getAttribute("aria-label"), "notes details");
  assert.deepEqual(
    [...document.querySelectorAll("[role=tab]")].map((tab) => tab.textContent),
    ["Tools (1)", "Resources (0)", "Prompts (0)", "Run a tool"],
  );
  const blocks = [...document.querySelectorAll("pre")];
  assert.equal(blocks.length, 2);
  for (const block of blocks) {
    assert.equal(block.getAttribute("tabindex"), "0");
    assert.equal(block.getAttribute("role"), "region");
    assert.match(block.getAttribute("aria-label") ?? "", /^search_notes (annotations|schema)$/u);
    assert.match(block.className, /focus-visible:ring-2/u);
  }
  assert.equal(document.querySelector("h3")?.textContent, "search_notes");
  assert.equal(document.querySelector("h4"), null);
  const problems = await axeProblems(markup);
  assert.equal(problems.length, 0, problems.join("\n"));
});

test("task profile fields are a named group whose menus have names", async () => {
  const markup = render(
    createElement(SubagentTaskProfileFields, {
      promptProfile: undefined,
      defaultPermissionMode: undefined,
      onPromptProfileChange: () => {},
      onDefaultPermissionModeChange: () => {},
    }),
  );
  const document = dom(markup);
  assert.equal(document.querySelector("[role=group]")?.getAttribute("aria-label"), "When used as a task profile");
  assert.equal(document.querySelectorAll("label").length, 0, "no label element wraps a menu button");
  assert.deepEqual(
    [...document.querySelectorAll("button[role=combobox]")].map((button) => button.getAttribute("aria-label")),
    ["Prompt size", "Permission mode"],
  );
  const problems = await axeProblems(markup);
  assert.equal(problems.length, 0, problems.join("\n"));
});

test("the Automations page title avoids duplicate h1 headings and keeps an accessible tablist switch (DESIGN.md)", async () => {
  const { AutomationsPageTitle } = await import("../src/settings/saved-workflows/AutomationsPageTitleSwitch.js");
  for (const workflowTabEnabled of [false, true]) {
    const markup = render(
      createElement(AutomationsPageTitle, { workflowTabEnabled, value: "automation", onValueChange: () => {} }),
    );
    const document = dom(markup);
    // The persistent window bar owns the destination h1 title (DESIGN.md "Shell and pages").
    assert.deepEqual([...document.querySelectorAll("h1")].map((heading) => heading.textContent), [], `workflow tab ${workflowTabEnabled}`);
    if (workflowTabEnabled) {
      const tablist = document.querySelector("[role=tablist]");
      assert.ok(tablist, "workflow switch renders an accessible tablist");
      assert.equal(document.querySelectorAll("[role=tab]").length, 2);
      const problems = await axeProblems(markup);
      assert.equal(problems.length, 0, problems.join("\n"));
    }
  }
});
