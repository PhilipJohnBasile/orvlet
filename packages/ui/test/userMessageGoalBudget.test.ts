// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/userMessageGoalBudget.test.ts
// The user's own message renders literally: a dollar amount is text, not a skill chip, and a goal's
// budget flags read compactly instead of as raw flags (specs/model-cost-and-budgets.md "Goal budget").
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseMentionMarkdown } from "../src/mentions/mentionMarkdown.js";
import { splitGoalCommandBudget } from "../src/v4/conversationGoalSummaryModel.js";

// The message component imports plugin icon images, which the bundler resolves to URLs.
register(
  `data:text/javascript,${encodeURIComponent(
    "export async function load(url, context, next) { if (url.endsWith('.png')) return { format: 'module', source: 'export default ' + JSON.stringify(url), shortCircuit: true }; return next(url, context); }",
  )}`,
);
const { ConversationUserInputContent } = await import("../src/v4/ConversationUserInputContent.js");

test("a dollar amount is text, while a $skill token is still a skill", () => {
  assert.deepEqual(parseMentionMarkdown("spend at most $0.001 or $5 today"), [
    { type: "text", text: "spend at most $0.001 or $5 today" },
  ]);
  assert.deepEqual(
    parseMentionMarkdown("use $code-review").filter((part) => part.type === "skill"),
    [{ type: "skill", label: "code-review" }],
  );
});

test("goal budget flags split into a compact budget and the objective", () => {
  assert.deepEqual(splitGoalCommandBudget(" --tokens 50k --cost $0.001 Name one color"), {
    budget: "50K tokens · $0.001",
    flags: "--tokens 50k --cost $0.001",
    objective: "Name one color",
    leadingSpace: " ",
  });
  assert.equal(splitGoalCommandBudget(" Name one color"), null);
  assert.equal(splitGoalCommandBudget(" --cost nope Name one color"), null);
});

test("the goal message shows the Goal chip, the budget and the objective, with no skill chip", () => {
  const html = renderToStaticMarkup(
    createElement(ConversationUserInputContent, {
      text: "/goal --tokens 50k --cost $0.001 Name one color",
    }),
  );
  assert.match(html, /data-v4-user-input-command="goal"/);
  assert.match(html, /data-v4-goal-budget="true" title="--tokens 50k --cost \$0.001">50K tokens · \$0.001<\/span>/);
  assert.match(html, /Name one color/);
  assert.equal(html.includes("--tokens"), true, "raw flags only in the hover title");
  assert.equal(/>[^<]*--tokens/.test(html), false, "raw flags are not visible text");
  assert.equal(html.includes("lucide-wand-sparkles"), false);
});

test("a plain message with a dollar amount renders literally", () => {
  const html = renderToStaticMarkup(
    createElement(ConversationUserInputContent, { text: "It costs $0.001 per call" }),
  );
  assert.equal(html, "It costs $0.001 per call");
});
