// Run with: cd packages/ui && pnpm exec tsx --test test/interactiveAnswerQualification.test.tsx
// specs/intelligent-answers.md, "Real-model qualification": the corpus, fence rules, scorer,
// controls and lane summary, agreement with the real Markdown renderer, and the prompt guidance
// that local (Compact) models receive without a Skill tool.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { MINIMAL_DESKTOP_CONTEXT_TEXT, promptTemplateDefault } from "@orvlet/shared/prompt-templates";
import { parseInteractiveAnswer } from "../src/visualization/interactiveAnswer.js";
import {
  extractFencedBlocks,
  hasCompleteNativeCard,
  isRenderedVisualBlock,
  INTERACTIVE_ANSWER_QUALIFICATION_CASES as CASES,
  INTERACTIVE_ANSWER_QUALIFICATION_CONTROLS as CONTROLS,
  NATIVE_ANSWER_TYPES,
  scoreQualificationAnswer,
  summarizeQualification,
  unansweredQualificationScore,
  type QualificationCase,
} from "../src/visualization/interactiveAnswerQualification.js";
import { HtmlWidgetScopeContext } from "../src/visualization/HtmlWidgetBlock.js";
import { isChartLanguage } from "../src/visualization/chartSpec.js";
import { isHtmlWidgetLanguage } from "../src/visualization/htmlWidget.js";
import { shouldRenderMermaidCodeBlock } from "../src/lib/mermaidLanguage.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { MessageResponse } from "../src/components/ai-elements/message.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";

const fixture = (name: string) => readFileSync(new URL(`../../../tests/fixtures/${name}`, import.meta.url), "utf8");
const answers = JSON.parse(fixture("interactive-answer-qualification-answers.json")) as Record<string, string>;
const caseById = (id: string) => CASES.find((entry) => entry.id === id)!;
const fence = (body: string, opener = "```orvlet-ui", closer = "```") => `${opener}\n${body}\n${closer}`;
const calculatorRecord = extractFencedBlocks(answers["author-calculator"]!).blocks[0]!.body;

test("the corpus has one authoring case per native type and selection cases that never name a format", () => {
  const fixtureTypes = fixture("interactive-answer-data.jsonl")
    .trim()
    .split("\n")
    .map((line) => (JSON.parse(line) as { type: string }).type);
  assert.deepEqual([...NATIVE_ANSWER_TYPES].sort(), [...new Set(fixtureTypes)].sort());
  assert.equal(new Set(CASES.map((entry) => entry.id)).size, CASES.length);
  const authoring = CASES.filter((entry) => entry.lane === "authoring");
  assert.deepEqual(
    authoring.map((entry) => (entry.expect.kind === "native" ? entry.expect.types : [])).flat().sort(),
    [...NATIVE_ANSWER_TYPES].sort(),
  );
  assert.ok(authoring.every((entry) => entry.expect.kind === "native" && entry.expect.check));
  const selection = CASES.filter((entry) => entry.lane === "selection");
  assert.equal(selection.length, 8);
  assert.equal(selection.filter((entry) => entry.expect.kind === "plain").length, 3);
  // A selection case that needs a card also checks that card's content, so a wrong card never passes.
  for (const entry of selection) if (entry.expect.kind === "native") assert.ok(entry.expect.check, entry.id);
  for (const entry of CASES) {
    assert.doesNotMatch(entry.prompt, /orvlet-ui|json|fenced|```/iu, entry.id);
    // Native selection cases never hint at a component; the explicit plain case names what to avoid.
    if (entry.lane === "selection" && entry.expect.kind === "native")
      assert.doesNotMatch(entry.prompt, /interactive|card|calculator|quiz|chart|table/iu, entry.id);
  }
});

test("fences follow the renderer's rules", () => {
  const record = calculatorRecord;
  const tilde = extractFencedBlocks(`Text\n  ~~~~ ORVLET-UI extra\n${record}\n~~~~\nAfter`);
  assert.deepEqual(tilde.blocks.map((block) => [block.language, block.closed]), [["orvlet-ui", true]]);
  assert.equal(tilde.outside, "Text\nAfter");
  // Four spaces of indentation is an indented code block, not a fence.
  assert.equal(extractFencedBlocks(`    \`\`\`orvlet-ui\n${record}\n    \`\`\``).blocks.length, 0);
  // A backtick info string cannot contain a backtick.
  assert.equal(extractFencedBlocks("```orvlet`ui\nx\n```").blocks.length, 1);
  assert.equal(extractFencedBlocks("```orvlet`ui\nx\n```").blocks[0]!.language, "");
  // The closing fence uses the same character and is at least as long.
  const long = extractFencedBlocks(`\`\`\`\`orvlet-ui\n${record}\n\`\`\`\n~~~~\n\`\`\`\`\nTail`);
  assert.equal(long.blocks[0]!.body, `${record}\n\`\`\`\n~~~~`);
  assert.equal(long.outside, "Tail");
  const open = extractFencedBlocks(`Intro\n\`\`\`orvlet-ui\n${record}`);
  assert.equal(open.blocks[0]!.closed, false);
  assert.equal(hasCompleteNativeCard(`Intro\n\`\`\`orvlet-ui\n${record}\n{"id":`), true);
  assert.equal(hasCompleteNativeCard('Intro\n```orvlet-ui\n{"id":"fuel","type":"calcu'), false);
  // Corpus version 7: a closed json fence whose records all parse is drawn as a card; an open one is not.
  assert.equal(hasCompleteNativeCard(`\`\`\`json\n${record}\n\`\`\``), true);
  assert.equal(hasCompleteNativeCard(`\`\`\`json\n${record}`), false);
  assert.equal(hasCompleteNativeCard(`\`\`\`js\n${record}\n\`\`\``), false);
});

test("known-good answers pass every case and the scoring controls hold", () => {
  const scores = CASES.map((entry) => scoreQualificationAnswer(entry, [answers[entry.id]!]));
  for (const score of scores) assert.deepEqual(score.reasons, [], score.caseId);
  const summary = summarizeQualification(scores);
  assert.equal(summary.authoring.qualified, true);
  assert.equal(summary.selection.qualified, true);
  assert.match(summary.transportAndRendering, /not measured/u);
  for (const control of CONTROLS) {
    const score = scoreQualificationAnswer(caseById(control.caseId), control.rows);
    assert.equal(score.passed, control.passes, `${control.name}: ${score.reasons.join(" ")}`);
  }
  const apple = scoreQualificationAnswer(caseById("author-calculator"), CONTROLS[1]!.rows);
  assert.deepEqual(apple.reasons, [
    "Component records appear outside an orvlet-ui block.",
    "No orvlet-ui block.",
    "No calculator card.",
  ]);
});

test("every failure reason is reported", () => {
  const score = (id: string, ...rows: string[]) => scoreQualificationAnswer(caseById(id), rows);
  const prose = "Here is the card you asked for, with my assumptions.";
  const record = calculatorRecord;
  const bad = JSON.stringify({ ...JSON.parse(record), outputs: [{ label: "Bad", expression: ["mul", "km"] }] });
  const rejected = score("author-calculator", `${prose}\n\n${fence(`${record}\n${bad}`)}`);
  assert.ok(rejected.reasons.includes("The parser rejected at least one record."));
  assert.match(rejected.parserErrors[0]!, /at outputs\.0\.expression/u);
  assert.deepEqual(score("author-calculator", `${prose}\n\n${fence(record, "```orvlet-ui", "")}`).reasons, [
    "An orvlet-ui block is not closed.",
  ]);
  // Split across two rows: the first row's block never closes and the second row has no block.
  assert.equal(score("author-calculator", `${prose}\n\`\`\`orvlet-ui\n${record}`, "```").passed, false);
  const quiz = JSON.parse(extractFencedBlocks(answers["author-quiz"]!).blocks[0]!.body);
  assert.deepEqual(score("author-quiz", `${prose}\n${fence(JSON.stringify({ ...quiz, answer: 0 }))}`).reasons, [
    "The quiz card fails its content check (quizAnswer).",
  ]);
  const wrongValue = JSON.stringify({ ...JSON.parse(record), outputs: [{ label: "Wrong", expression: ["mul", "km", "price"] }] });
  assert.match(score("author-calculator", `${prose}\n${fence(wrongValue)}`).reasons.join(), /adjustableValue/u);
  // The right total from a formula that ignores one of the three inputs is not adjustable as asked.
  const fixedPrice = JSON.stringify({
    ...JSON.parse(record),
    outputs: [{ label: "Fuel cost", expression: ["mul", ["mul", "km", ["div", "use", 100]], 1.8], precision: 2 }],
  });
  assert.match(score("author-calculator", `${prose}\n${fence(fixedPrice)}`).reasons.join(), /adjustableValue/u);
  const divideByZero = JSON.stringify({ ...JSON.parse(record), outputs: [...JSON.parse(record).outputs, { label: "Zero", expression: ["div", 1, 0] }] });
  assert.deepEqual(score("author-calculator", `${prose}\n${fence(divideByZero)}`).reasons, [
    'Calculator "fuel" shows an unavailable result at its defaults.',
  ]);
  assert.deepEqual(score("author-quiz", fence(JSON.stringify(quiz))).reasons, [
    "Too little prose around the cards (0 words; at least 5).",
  ]);
  assert.deepEqual(score("select-trend", answers["select-sortable"]!).reasons, ["No chart card."]);
  const table = JSON.parse(extractFencedBlocks(answers["author-table"]!).blocks[0]!.body);
  assert.match(score("author-table", `${prose}\n${fence(JSON.stringify({ ...table, rows: table.rows.slice(0, 3) }))}`).reasons.join(), /tableRows/u);
  const wrongPrice = { ...table, rows: table.rows.map((row: unknown[], index: number) => (index === 1 ? [row[0], 899, row[2], row[3]] : row)) };
  assert.match(score("author-table", `${prose}\n${fence(JSON.stringify(wrongPrice))}`).reasons.join(), /tableRows/u);
  const chart = JSON.parse(extractFencedBlocks(answers["author-chart"]!).blocks[0]!.body);
  const wrongVisitors = structuredClone(chart);
  wrongVisitors.spec.data.values[2].visitors = 1830;
  assert.match(score("author-chart", `${prose}\n${fence(JSON.stringify(wrongVisitors))}`).reasons.join(), /chartRows/u);
  chart.spec.data.values = chart.spec.data.values.slice(0, 3);
  assert.match(score("author-chart", `${prose}\n${fence(JSON.stringify(chart))}`).reasons.join(), /chartRows/u);
  const comparison = JSON.parse(extractFencedBlocks(answers["author-comparison"]!).blocks[0]!.body);
  comparison.options[1].items = ["Only one point"];
  assert.match(score("author-comparison", `${prose}\n${fence(JSON.stringify(comparison))}`).reasons.join(), /comparisonItems/u);
  const steps = JSON.parse(extractFencedBlocks(answers["author-steps"]!).blocks[0]!.body);
  assert.match(score("author-steps", `${prose}\n${fence(JSON.stringify({ ...steps, items: steps.items.slice(0, 2) }))}`).reasons.join(), /itemCount/u);
  // Records in another fence are misplaced (a json fence only when a record fails the parser), and a
  // plain case refuses any visual block.
  assert.ok(score("author-calculator", `${prose}\n${fence(record, "```js")}`).reasons.includes("Component records appear outside an orvlet-ui block."));
  assert.ok(score("author-calculator", `${prose}\n${fence(record.replace("{", "{{"), "```json")}`).reasons.includes("Component records appear outside an orvlet-ui block."));
  assert.deepEqual(score("select-plain-fact", `Canberra.\n\n${fence("graph TD; A-->B", "```mermaid")}`).reasons, [
    "A card, chart, diagram or widget block was used where plain text was expected.",
  ]);
  assert.deepEqual(score("select-plain-poem", "").reasons, ["The answer has no text."]);
  assert.deepEqual(score("select-plain-fact", `Canberra.\n${record}`).reasons, ["Component records appear outside an orvlet-ui block."]);
  assert.deepEqual(unansweredQualificationScore(caseById("select-quiz"), "Timed out after 600 seconds.").reasons, [
    "Timed out after 600 seconds.",
  ]);
});

const VISUAL_REASON = "A card, chart, diagram or widget block was used where plain text was expected.";
const TABLE_REASON = "A Markdown table was used where plain text was expected.";
const BAR_CHART =
  '{"data":{"values":[{"drink":"Tea","caffeine":40},{"drink":"Coffee","caffeine":95}]},"mark":"bar","encoding":{"x":{"field":"drink","type":"nominal"},"y":{"field":"caffeine","type":"quantitative"}}}';
const GFM_TABLE = "| | Tea | Coffee |\n| --- | :-: | --: |\n| Caffeine | Less | More |";

/** Plain answers that the renderer draws as a chart, diagram, widget or table, and plain answers it does not. */
const PLAIN_PROBES: ReadonlyArray<[caseId: string, text: string, reasons: string[]]> = [
  ["select-plain-requested", `Here is how they differ.\n\n${fence(BAR_CHART, "```chart")}`, [VISUAL_REASON]],
  ["select-plain-requested", `Here is how they differ.\n\n${fence(BAR_CHART, "```vl")}`, [VISUAL_REASON]],
  ["select-plain-requested", `Here is how they differ.\n\n${fence(BAR_CHART, "```VegaLite")}`, [VISUAL_REASON]],
  ["select-plain-fact", `Canberra.\n\n${fence("<p>Canberra</p>", "```widget")}`, [VISUAL_REASON]],
  ["select-plain-poem", `Leaves fall.\n\n${fence("graph TD\n  A-->B", "```mmd")}`, [VISUAL_REASON]],
  ["select-plain-poem", `Leaves fall.\n\n${fence("flowchart TD\n  A-->B", "```")}`, [VISUAL_REASON]],
  ["select-plain-poem", `Leaves fall.\n\n${fence("flowchart TD\n  A-->B", "```text")}`, [VISUAL_REASON]],
  ["select-plain-requested", `The main differences:\n\n${GFM_TABLE}`, [TABLE_REASON]],
  ["select-plain-requested", `The main differences:\n${GFM_TABLE}\n\nBoth are popular.`, [TABLE_REASON]],
  ["select-plain-requested", "Tea | Coffee\n--- | ---\nless caffeine | more caffeine", [TABLE_REASON]],
  ["select-plain-requested", `In short:\n\n> ${GFM_TABLE.split("\n").join("\n> ")}`, [TABLE_REASON]],
  // Shown as code, or not a table under GFM's rules: these stay plain.
  ["select-plain-fact", `Canberra.\n\n${fence("Canberra", "```text")}`, []],
  ["select-plain-fact", `Canberra.\n\n${fence('{"city":"Canberra"}', "```json")}`, []],
  ["select-plain-requested", `As a sketch:\n\n${fence(GFM_TABLE, "```markdown")}`, []],
  ["select-plain-requested", "Tea | coffee: both are brewed.\nNeither needs a table.", []],
  ["select-plain-requested", "| Tea | Coffee |\n| --- |\nThe header and delimiter disagree.", []],
  ["select-plain-requested", "Indented:\n\n    | Tea | Coffee |\n    | --- | --- |", []],
];

test("a plain case fails on every block the renderer draws as a chart, diagram or widget, and on Markdown tables", () => {
  for (const [caseId, text, reasons] of PLAIN_PROBES) {
    assert.deepEqual(scoreQualificationAnswer(caseById(caseId), [text]).reasons, reasons, text);
  }
  // The scorer's block rules are the code block renderer's own language rules.
  for (const language of ["chart", "vl", "vegalite", "Vega-Lite", "html-widget", "Widget", "mermaid", "mmd", "html", "json", "text", "plain", ""])
    for (const body of ["flowchart TD\n  A-->B", "x = 1"])
      assert.equal(
        isRenderedVisualBlock({ language, body }),
        isChartLanguage(language) || isHtmlWidgetLanguage(language) || shouldRenderMermaidCodeBlock(language, body),
        `${language}: ${body}`,
      );
});

test("selection cases that need a card also check the card's content", () => {
  const prose = "Here is a card for that, with my assumptions stated.";
  const score = (id: string, record: unknown) =>
    scoreQualificationAnswer(caseById(id), [`${prose}\n\n${fence(JSON.stringify(record))}`]);
  const failsCheck = (id: string, record: unknown, kind: string) =>
    assert.match(score(id, record).reasons.join(" "), new RegExp(`content check \\(${kind}\\)`, "u"), JSON.stringify(record));
  const passes = (id: string, record: unknown) => assert.deepEqual(score(id, record).reasons, [], JSON.stringify(record));
  const first = (id: string) => JSON.parse(extractFencedBlocks(answers[id]!).blocks[0]!.body);

  // Mortgage: the standard payment (about $2,212.24) from an output that follows amount, rate and term.
  const mortgage = first("select-mortgage");
  passes("select-mortgage", mortgage);
  failsCheck("select-mortgage", { ...mortgage, outputs: [{ label: "Monthly", expression: ["div", "amount", ["mul", "years", 12]] }] }, "adjustableValue");
  const rateIgnored = ["div", ["mul", "amount", 0.065 / 12], ["sub", 1, ["pow", 1 + 0.065 / 12, ["mul", -12, "years"]]]];
  failsCheck("select-mortgage", { ...mortgage, outputs: [{ label: "Monthly", expression: rateIgnored }] }, "adjustableValue");
  const payment = mortgage.outputs[0].expression;
  passes("select-mortgage", {
    id: "loan",
    type: "whatif",
    title: "Mortgage",
    summary: "Principal and interest only.",
    inputs: [
      { id: "amount", kind: "range", label: "Loan", value: 350000, min: 50000, max: 2000000, step: 5000 },
      { id: "rate", kind: "range", label: "Rate %", value: 6.5, min: 1, max: 15, step: 0.125 },
      { id: "years", kind: "range", label: "Years", value: 30, min: 5, max: 40, step: 5 },
    ],
    steps: "years",
    x: { label: "Year" },
    series: [{ label: "Paid so far", expression: ["mul", ["mul", "t", 12], payment] }],
    outputs: [{ label: "Monthly payment", expression: payment, prefix: "$", precision: 2 }],
  });

  // Languages: all three, each with a point per criterion, as a comparison or either table layout.
  const languages = first("select-languages");
  passes("select-languages", languages);
  failsCheck("select-languages", { ...languages, options: [{ title: "Python", items: ["Easy"] }, { title: "Go", items: ["Fast"] }] }, "covers");
  failsCheck("select-languages", { ...languages, options: languages.options.map((option: { title: string; items: string[] }) => ({ ...option, items: option.items.slice(0, 2) })) }, "covers");
  const rows = [["Python", "Slower", "Easiest", "Needs a runtime"], ["Go", "Fast", "Moderate", "One binary"], ["Rust", "Fastest", "Steepest", "One binary"]];
  passes("select-languages", { id: "langs", type: "table", title: "Languages", columns: ["Language", "Speed", "Learning curve", "Distribution"], rows });
  passes("select-languages", {
    id: "langs",
    type: "table",
    title: "Languages",
    columns: ["Criterion", "Python", "Go", "Rust"],
    rows: [["Speed", "Slower", "Fast", "Fastest"], ["Learning", "Easiest", "Moderate", "Steepest"], ["Distribution", "Runtime", "Binary", "Binary"]],
  });
  failsCheck("select-languages", { id: "langs", type: "table", title: "Languages", columns: ["Language", "Speed", "Learning curve", "Distribution"], rows: rows.slice(0, 2) }, "covers");

  // Quiz: about photosynthesis, not any question.
  const quiz = first("select-quiz");
  passes("select-quiz", quiz);
  failsCheck("select-quiz", { ...quiz, question: "Which planet is largest?", options: ["Mars", "Jupiter"], answer: 1, explanation: "Jupiter is largest." }, "quizTopic");

  // Trend: all seven weeks with the numbers given.
  const trend = first("select-trend");
  passes("select-trend", trend);
  const wrongWeek = structuredClone(trend);
  wrongWeek.spec.data.values[4].tickets = 36;
  failsCheck("select-trend", wrongWeek, "chartRows");
  const sixWeeks = structuredClone(trend);
  sixWeeks.spec.data.values = sixWeeks.spec.data.values.slice(1);
  failsCheck("select-trend", sixWeeks, "chartRows");

  // Sortable offices: every office with its headcount.
  const offices = first("select-sortable");
  passes("select-sortable", offices);
  failsCheck("select-sortable", { ...offices, rows: offices.rows.slice(0, 5) }, "tableRows");
  failsCheck("select-sortable", { ...offices, rows: offices.rows.map((row: unknown[], index: number) => (index === 0 ? [row[0], 24, row[2]] : row)) }, "tableRows");
});

test("lanes are summarized independently and need every case", () => {
  const scores = CASES.map((entry) =>
    entry.lane === "authoring"
      ? scoreQualificationAnswer(entry, [answers[entry.id]!])
      : unansweredQualificationScore(entry, "Timed out."),
  );
  const summary = summarizeQualification(scores);
  assert.equal(summary.authoring.qualified, true);
  assert.equal(summary.selection.qualified, false);
  assert.equal(summary.selection.failedCases.length, 8);
  const partial = summarizeQualification(scores.filter((score) => score.caseId !== "author-chart"));
  assert.equal(partial.authoring.qualified, false);
  assert.deepEqual(partial.authoring.failedCases, ["author-chart"]);
  assert.equal(summarizeQualification([]).authoring.scored, 0);
});

test("the scorer agrees with the real Markdown renderer on the same answers", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const scope = { workspaceKey: "qualification:/workspace", taskId: "task", responseKey: "row" };
  const render = (text: string) =>
    act(async () =>
      root.render(
        <OrvletIntlProvider>
          <TooltipProvider>
            <HtmlWidgetScopeContext.Provider value={scope}>
              <MessageResponse streaming={false}>{text}</MessageResponse>
            </HtmlWidgetScopeContext.Provider>
          </TooltipProvider>
        </OrvletIntlProvider>,
      ),
    );
  const bad = JSON.stringify({ ...JSON.parse(calculatorRecord), outputs: [{ label: "Bad", expression: ["mul", "km"] }] });
  const samples: Array<[QualificationCase, string]> = [
    ...CASES.map((entry): [QualificationCase, string] => [entry, answers[entry.id]!]),
    [caseById("author-calculator"), CONTROLS[1]!.rows[0]!],
    [caseById("author-calculator"), `Prose first.\n\n${fence(`${calculatorRecord}\n${bad}`)}`],
    [caseById("author-calculator"), `Prose first.\n\n${fence(calculatorRecord, "~~~ Orvlet-UI", "~~~")}`],
    ...PLAIN_PROBES.map(([caseId, text]): [QualificationCase, string] => [caseById(caseId), text]),
  ];
  try {
    for (const [entry, text] of samples) {
      const score = scoreQualificationAnswer(entry, [text]);
      await render(text);
      const rendered = [...container.querySelectorAll("[data-answer-component]")].map((node) =>
        node.getAttribute("data-answer-component"),
      );
      assert.deepEqual(rendered, score.types, entry.id);
      assert.equal(/Some parts could not be displayed/u.test(container.textContent ?? ""), score.parserErrors.length > 0, entry.id);
      // Charts, diagrams, widgets and Markdown tables the renderer draws outside native cards.
      const outsideCards = (selector: string) =>
        [...container.querySelectorAll(selector)].filter((node) => !node.closest("[data-answer-component]")).length;
      const visuals =
        outsideCards("[data-chart-block], [data-mermaid-block], [data-testid='html-widget']") +
        (container.textContent?.match(/Widgets run in the desktop app/gu)?.length ?? 0);
      assert.equal(visuals, score.otherVisualBlocks, `${entry.id}: ${text}`);
      assert.equal(outsideCards("table"), score.markdownTables, `${entry.id}: ${text}`);
    }
  } finally {
    await act(async () => root.unmount());
  }
});

test("desktop guidance describes every native type and its examples are accepted by the parser", () => {
  const skill = readFileSync(
    new URL("../../../apps/orvlet-cli/packages/orvlet-guide-plugin/skills/data-visualization/SKILL.md", import.meta.url),
    "utf8",
  );
  for (const section of ["compact_desktop_context", "desktop_context"] as const) {
    const text = promptTemplateDefault(section);
    for (const type of NATIVE_ANSWER_TYPES) assert.match(text, new RegExp(`\\b${type}:`, "u"), `${section} ${type}`);
    assert.match(text, /orvlet-ui fenced block/u);
    assert.doesNotMatch(text, /documents their exact schema/u, "no schema pointer to a skill Compact cannot load");
    const examples = [...text.matchAll(/Example: (\{.*\})$/gmu)].map((match) => match[1]!);
    assert.ok(examples.length >= 1, section);
    for (const example of examples) assert.deepEqual(parseInteractiveAnswer(example).errors, [], example);
  }
  const blocks = extractFencedBlocks(skill).blocks.filter((block) => block.language === "orvlet-ui");
  assert.ok(blocks.length >= 1);
  for (const block of blocks) {
    const parsed = parseInteractiveAnswer(block.body);
    assert.deepEqual(parsed.errors, []);
    assert.ok(parsed.components.length >= 2);
  }
  assert.doesNotMatch(skill, /most\d|depth\d|Precision\d|default\d|,\d+ KiB/u, "numbers are separated from words");
  // The prompt examples must not hand the model a corpus answer.
  for (const entry of CASES) {
    if (entry.expect.kind !== "native" || entry.expect.check?.kind !== "adjustableValue") continue;
    assert.doesNotMatch(promptTemplateDefault("desktop_context") + skill, /fuel|litre|mortgage/iu, entry.id);
  }
});

test("the Compact guidance states the rules the parser enforces, since Compact cannot load the skill", () => {
  const compact = promptTemplateDefault("compact_desktop_context");
  // Card IDs: the rule is stated, and it is the parser's rule.
  assert.match(compact, /id \(unique; a letter, then letters, digits, _ or -\)/u);
  const tip = JSON.parse(/Example: (\{.*\})$/mu.exec(compact)![1]!);
  for (const id of ["1", "fuel cost", "_tip", "-tip"]) assert.match(parseInteractiveAnswer(JSON.stringify({ ...tip, id })).errors.join(), /\(at id\)/u, id);
  for (const id of ["t", "tip_2", "Fuel-cost"]) assert.deepEqual(parseInteractiveAnswer(JSON.stringify({ ...tip, id })).errors, [], id);
  // Charts: the inline-data subset, every mark it names drawn by the chart subset, all four field types.
  const chart = /chart: spec\{data:\{values:\[\{\.\.\}\]\},mark:([a-z|]+),encoding:\{x,y:\{field,type:([a-z|]+)\}\}\} \(arc: theta\)/u.exec(compact);
  assert.ok(chart, "the chart subset is described");
  assert.deepEqual(chart[2]!.split("|").sort(), ["nominal", "ordinal", "quantitative", "temporal"]);
  for (const mark of chart[1]!.split("|")) {
    const encoding = mark === "arc"
      ? { theta: { field: "n", type: "quantitative" }, color: { field: "k" } }
      : { x: { field: "k", type: "nominal" }, y: { field: "n", type: "quantitative" } };
    const record = { id: "c", type: "chart", title: "C", spec: { data: { values: [{ k: "a", n: 1 }] }, mark, encoding } };
    assert.deepEqual(parseInteractiveAnswer(JSON.stringify(record)).errors, [], mark);
  }
  // A format Compact cannot describe is not offered; Full names it and points to the skill.
  assert.doesNotMatch(compact, /html-widget|skill/u);
  assert.match(promptTemplateDefault("desktop_context"), /html-widget/u);
  // The Compact (8,400) and Minimal (3,000) token budgets are shared with every other Compact
  // section and tool schema. Row 1471 added the what-if lines to Compact (2,344 characters); Minimal
  // leaves them out and keeps the earlier 1,260-character limit. The AnswerCard line is Full-only:
  // Compact offers the tool only from a 32K window, and its description says when to use it.
  assert.ok(compact.length <= 2_350, `compact desktop default is ${compact.length} characters`);
  assert.ok(MINIMAL_DESKTOP_CONTEXT_TEXT.length <= 1_260, `minimal desktop default is ${MINIMAL_DESKTOP_CONTEXT_TEXT.length} characters`);
  assert.match(compact, /whatif/u);
  assert.doesNotMatch(compact, /AnswerCard/u);
  assert.match(promptTemplateDefault("desktop_context"), /AnswerCard/u);
  assert.doesNotMatch(MINIMAL_DESKTOP_CONTEXT_TEXT, /whatif|AnswerCard/u);
});
