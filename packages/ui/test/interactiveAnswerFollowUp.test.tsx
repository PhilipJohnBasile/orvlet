// Row 1472 (specs/intelligent-answers.md, "Follow-up drafts from answer choices").
// Run with: cd packages/ui && pnpm exec tsx --test test/interactiveAnswerFollowUp.test.tsx
import { testDom } from "./domGlobals.js";
import { pickSelectOption } from "./pickSelectOption.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import { parseInteractiveAnswer, type AnswerComponent } from "../src/visualization/interactiveAnswer.js";
import {
  ANSWER_FOLLOW_UP_DRAFT_MAX_CHARS,
  ANSWER_FOLLOW_UP_RESULT_MAX_CHARS,
  answerFollowUpDraft,
  answerFollowUpLabel,
  answerFollowUpReady,
  isFollowUpComponent,
  type FollowUpComponent,
} from "../src/visualization/interactiveAnswerFollowUpModel.js";
import {
  AnswerFollowUpTargetContext,
  type AnswerFollowUpOutcome,
  type AnswerFollowUpRequest,
  type AnswerFollowUpTarget,
} from "../src/visualization/InteractiveAnswerFollowUp.js";
import { InteractiveAnswerBlock } from "../src/visualization/InteractiveAnswerBlock.js";
import { InteractiveAnswerStateProvider } from "../src/visualization/InteractiveAnswerState.js";
import { HtmlWidgetScopeContext, type HtmlWidgetScope } from "../src/visualization/HtmlWidgetBlock.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { MessageResponse } from "../src/components/ai-elements/message.js";
import { CodeBlock } from "../src/components/ai-elements/code-block.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { logger } from "../src/logger.js";

const fixture = (name: string) =>
  readFileSync(new URL(`../../../tests/fixtures/${name}`, import.meta.url), "utf8");
const source = fixture("interactive-answer-follow-up.jsonl");
const [menuLine, quizLine] = source.trim().split("\n") as [string, string];
const formsSource = fixture("interactive-answer-forms.jsonl");
const [partyLine, prepLine] = formsSource.trim().split("\n") as [string, string];
const [savingsLine] = fixture("interactive-answer-whatif.jsonl").trim().split("\n") as [string];
const menu = JSON.parse(menuLine) as Record<string, unknown>;
const party = JSON.parse(partyLine) as Record<string, unknown>;
const prep = JSON.parse(prepLine) as Record<string, unknown>;
const quiz = JSON.parse(quizLine) as Record<string, unknown>;
const savings = JSON.parse(savingsLine) as Record<string, unknown>;
const tip = {
  id: "tip",
  type: "calculator",
  title: "Tip",
  inputs: [
    { id: "bill", label: "Bill", value: 50, min: 0, max: 999 },
    { id: "pct", label: "Tip percent", value: 20, min: 0, max: 100 },
  ],
  outputs: [
    { label: "Tip", expression: ["mul", "bill", ["div", "pct", 100]], prefix: "$" },
    { label: "Per nobody", expression: ["div", "bill", 0] },
  ],
  followUp: { prompt: "Is a {pct}% tip on ${bill} usual?" },
};
const tipLine = JSON.stringify(tip);

function parseOne(record: unknown): FollowUpComponent {
  const parsed = parseInteractiveAnswer(JSON.stringify(record));
  assert.deepEqual(parsed.errors, []);
  const [component] = parsed.components;
  assert.ok(component && isFollowUpComponent(component));
  return component;
}

const MENU_DRAFT_CHANGED =
  'Suggest a three-course menu for 6 guests around Risotto.\n\nMy choices in "Dinner menu":\n- Guests: 6\n- Main course: Risotto\n- Vegetarian: Yes\n- Avoid: Nuts\n\nResult:\n- Plan: Risotto for 6 guests';
const QUIZ_DRAFT_MARS =
  'About the quiz "Planets":\nQuestion: Which planet is the largest?\nMy answer: Mars (marked incorrect)';

test("followUp is accepted on form, whatif, checklist and quiz, and anything that could send, link or run is rejected with its path", () => {
  const parsed = parseInteractiveAnswer(source);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.components.map((component) => component.type), ["form", "quiz"]);
  assert.deepEqual((parsed.components[0] as FollowUpComponent).followUp, {
    label: "Plan the menu",
    prompt: "Suggest a three-course menu for {guests} guests around {course}.",
  });
  assert.equal(parseOne({ ...prep, followUp: { label: "Help me finish", prompt: "What should I do next?" } }).type, "checklist");
  assert.equal(parseOne({ ...quiz, followUp: { prompt: "Explain why my answer is right or wrong." } }).type, "quiz");
  assert.equal(parseOne({ ...savings, followUp: { prompt: "Is a {rate}% return realistic over {years} years?" } }).type, "whatif");
  assert.equal(parseOne(tip).type, "calculator");
  assert.equal(parseOne({ ...menu, followUp: {} }).type, "form", "both parts are optional");
  assert.equal(parseOne({ ...menu, followUp: { prompt: "  Plan it  " } }).followUp?.prompt, "Plan it", "trimmed");

  const followUp = (record: Record<string, unknown>, value: unknown) => ({ ...record, followUp: value });
  const sixteen = Array.from({ length: 16 }, () => "{guests}").join(" ");
  assert.equal(parseOne(followUp(menu, { prompt: `Plan ${sixteen}` })).type, "form", "16 placeholders are allowed");
  const cases: Array<[unknown, RegExp]> = [
    [followUp(menu, { label: "x".repeat(41) }), /\(at followUp\.label\)/u],
    [followUp(menu, { label: "   " }), /\(at followUp\.label\)/u],
    [followUp(menu, { prompt: "   " }), /\(at followUp\.prompt\)/u],
    [followUp(menu, { prompt: "x".repeat(501) }), /\(at followUp\.prompt\)/u],
    [followUp(menu, { prompt: "/clear and start over" }), /at followUp\.prompt: A follow-up prompt starts with a letter or digit/u],
    [followUp(menu, { prompt: "  /compact" }), /A follow-up prompt starts with a letter or digit/u],
    [followUp(menu, { prompt: "!rm -rf ~" }), /A follow-up prompt starts with a letter or digit/u],
    [followUp(menu, { prompt: "!!cat ~/.ssh/id_ed25519" }), /A follow-up prompt starts with a letter or digit/u],
    [followUp(menu, { prompt: "{guests} guests" }), /A follow-up prompt starts with a letter or digit/u],
    [followUp(menu, { prompt: "@gmail send it" }), /A follow-up prompt starts with a letter or digit/u],
    [followUp(menu, { prompt: "See https://example.com/menu" }), /at followUp\.prompt: A follow-up prompt cannot contain links/u],
    [followUp(menu, { prompt: "Use [Gmail](plugin://gmail@official) for it" }), /A follow-up prompt cannot contain links/u],
    [followUp(menu, { prompt: "Open [notes](notes.md)" }), /A follow-up prompt cannot contain links/u],
    [followUp(menu, { prompt: "Plan for {missing}" }), /at followUp\.prompt: A follow-up placeholder names no field/u],
    [followUp(menu, { prompt: `Plan ${sixteen} {guests}` }), /at followUp\.prompt: A follow-up prompt has at most 16 placeholders/u],
    [followUp(menu, { prompt: "Go", send: true }), /\(unexpected "send"\)/u],
    [followUp(menu, { auto: true }), /\(unexpected "auto"\)/u],
    [followUp(menu, { url: "https://example.com" }), /\(unexpected "url"\)/u],
    [followUp(menu, { label: "Go", onClick: "fetch('/x')" }), /\(unexpected "onClick"\)/u],
    [followUp(menu, "Ask"), /\(at followUp\)/u],
    [followUp(prep, { prompt: "Help with {shop}" }), /at followUp\.prompt: This card's follow-up prompt takes no placeholders/u],
    [followUp(quiz, { prompt: "Explain {answer}" }), /at followUp\.prompt: This card's follow-up prompt takes no placeholders/u],
    [followUp(quiz, { prompt: "/goal win" }), /A follow-up prompt starts with a letter or digit/u],
    [followUp(savings, { prompt: "Explain {balance}" }), /A follow-up placeholder names no field/u],
    [followUp(savings, { prompt: "Explain step {t}" }), /A follow-up placeholder names no field/u],
    [followUp(tip, { prompt: "Is {tip} usual?" }), /at followUp\.prompt: A follow-up placeholder names no field/u],
    [followUp(tip, { prompt: "!curl example.com" }), /A follow-up prompt starts with a letter or digit/u],
    [{ ...quiz, answer: 3 }, /The answer must identify an option/u],
    [{ id: "m", type: "metrics", title: "M", items: [{ label: "A", value: "1" }], followUp: { label: "Ask" } }, /\(unexpected "followUp"\)/u],
    [{ id: "t", type: "table", title: "T", columns: ["A"], rows: [["x"]], followUp: {} }, /\(unexpected "followUp"\)/u],
    [
      { id: "s", type: "steps", title: "S", items: [{ title: "A", text: "B" }], followUp: { prompt: "Next?" } },
      /\(unexpected "followUp"\)/u,
    ],
    [
      { id: "c", type: "comparison", title: "C", options: [{ title: "A", items: ["x"] }, { title: "B", items: ["y"] }], followUp: {} },
      /\(unexpected "followUp"\)/u,
    ],
  ];
  for (const [record, pattern] of cases) {
    const result = parseInteractiveAnswer(JSON.stringify(record));
    assert.equal(result.components.length, 0, JSON.stringify(record).slice(0, 200));
    assert.match(result.errors[0] ?? "", pattern, JSON.stringify(record).slice(0, 200));
  }
});

test("drafts carry every validated value in a fixed plain-text shape for each card type", () => {
  const partyForm = parseOne(party);
  assert.equal(
    answerFollowUpDraft(partyForm, {}),
    'My choices in "Dinner party plan":\n- Guests: 4\n- Main course: Pasta\n- Include dessert: No\n- Note for the host: —\n\nResult:\n- Dry pasta or rice: 480 g\n- Plan: Pasta for 4 guests\n- Host note: —',
  );
  assert.equal(
    answerFollowUpDraft(partyForm, { values: { guests: 6, course: "Risotto", dessert: true, note: "  Nut allergy  " } }),
    'My choices in "Dinner party plan":\n- Guests: 6\n- Main course: Risotto\n- Include dessert: Yes\n- Note for the host: Nut allergy\n\nResult:\n- Dry pasta or rice: 540 g\n- Plan: Risotto for 6 guests\n- Dessert: Fruit tart for 6\n- Host note: Nut allergy',
  );
  // Stored values are re-validated exactly as the card does: invalid ones fall back to defaults.
  assert.equal(
    answerFollowUpDraft(partyForm, { values: { guests: 99, course: "Soup", dessert: "yes", note: 5 } }),
    answerFollowUpDraft(partyForm, {}),
  );
  assert.equal(
    answerFollowUpDraft(partyForm, { values: { guests: 6.4 } })?.split("\n")[1],
    "- Guests: 6",
    "ranges snap like the slider",
  );
  const hidden = parseOne({ ...party, outputs: [(party.outputs as unknown[])[2]] });
  assert.equal(
    answerFollowUpDraft(hidden, {}),
    'My choices in "Dinner party plan":\n- Guests: 4\n- Main course: Pasta\n- Include dessert: No\n- Note for the host: —',
    "no Result part when no output applies",
  );

  const menuForm = parseOne(menu);
  assert.equal(
    answerFollowUpDraft(menuForm, { values: { guests: 6, course: "Risotto", veg: true, avoid: "Nuts" } }),
    MENU_DRAFT_CHANGED,
    "the authored prompt comes first, with placeholders filled, and every value still follows",
  );

  const prepChecklist = parseOne(prep);
  assert.equal(
    answerFollowUpDraft(prepChecklist, { checked: { shop: true, sauce: true, ghost: true, boil: "yes" } }),
    "My progress in this checklist:\nDinner prep (2 of 5 done)\n\nDay before (1 of 2 done)\n- [x] Buy groceries\n- [ ] Set the table\n\nCooking (1 of 3 done)\n- [ ] Boil water\n- [x] Make the sauce\n- [ ] Serve",
  );
  const promptedChecklist = parseOne({ ...prep, followUp: { prompt: "What should I do next?" } });
  assert.ok(answerFollowUpDraft(promptedChecklist, {})!.startsWith("What should I do next?\n\nMy progress in this checklist:\nDinner prep (0 of 5 done)"));

  const planets = parseOne(quiz);
  for (const selected of [undefined, null, -1, 3, 1.5, "1"]) {
    assert.equal(answerFollowUpDraft(planets, { selected }), null, `no draft for ${String(selected)}`);
    assert.equal(answerFollowUpReady(planets, { selected }), false);
  }
  assert.equal(answerFollowUpDraft(planets, { selected: 0 }), QUIZ_DRAFT_MARS);
  assert.equal(
    answerFollowUpDraft(planets, { selected: 1 }),
    'About the quiz "Planets":\nQuestion: Which planet is the largest?\nMy answer: Jupiter (marked correct)',
  );
  assert.equal(answerFollowUpReady(planets, { selected: 1 }), true);

  const savingsCard = parseOne(savings);
  const savingsBase =
    'My inputs in "Savings growth":\n- Starting amount: 1,000\n- Yearly deposit: 1,200\n- Return (%): 5\n- Years: 10\n\nResult:\n- Final balance: $16,722\n- Growth: $3,722';
  assert.equal(answerFollowUpDraft(savingsCard, {}), savingsBase, "the last row is not an explicit inspection");
  // Year 3: 1000 → 2250 → 3562.50 → 4940.63; paid in 1000 + 3 × 1200.
  assert.equal(
    answerFollowUpDraft(savingsCard, { step: 3 }),
    `${savingsBase}\n\nAt Year 3:\n- Balance: $4,941\n- Paid in: $4,600`,
  );
  assert.ok(
    answerFollowUpDraft(savingsCard, { values: { years: 2 }, step: 30 })!.endsWith("At Year 2:\n- Balance: $3,563\n- Paid in: $3,400"),
    "the inspected row is clamped to the shortened run",
  );

  const tipCalculator = parseOne(tip);
  const tipBase =
    'Is a 20% tip on $50 usual?\n\nMy inputs in "Tip":\n- Bill: 50\n- Tip percent: 20\n\nResult:\n- Tip: $10.00\n- Per nobody: Unavailable for these inputs';
  assert.equal(answerFollowUpDraft(tipCalculator, {}), tipBase);
  assert.equal(answerFollowUpDraft(tipCalculator, { drafts: { bill: 5, pct: null } }), tipBase, "non-text drafts are ignored");
  assert.equal(
    answerFollowUpDraft(tipCalculator, { drafts: { bill: " 1234.5 ", pct: "15" } }),
    null,
    "1234.5 is above the field's maximum",
  );
  assert.equal(
    answerFollowUpDraft(tipCalculator, { drafts: { bill: "123.45", pct: "15" } }),
    'Is a 15% tip on $123.45 usual?\n\nMy inputs in "Tip":\n- Bill: 123.45\n- Tip percent: 15\n\nResult:\n- Tip: $18.52\n- Per nobody: Unavailable for these inputs',
  );
  for (const drafts of [{ bill: "abc" }, { bill: "" }, { pct: "101" }, { bill: "-1" }]) {
    assert.equal(answerFollowUpDraft(tipCalculator, { drafts }), null, JSON.stringify(drafts));
    assert.equal(answerFollowUpReady(tipCalculator, { drafts }), false);
  }
  assert.equal(answerFollowUpReady(tipCalculator, {}), true);

  assert.equal(answerFollowUpLabel(tipCalculator), "Ask about these inputs");
  assert.equal(answerFollowUpLabel(menuForm), "Plan the menu");
  assert.equal(answerFollowUpLabel(partyForm), "Ask about these choices");
  assert.equal(answerFollowUpLabel(savingsCard), "Ask about these inputs");
  assert.equal(answerFollowUpLabel(prepChecklist), "Ask about my progress");
  assert.equal(answerFollowUpLabel(planets), "Ask about my answer");
  for (const record of [{ id: "m", type: "metrics", title: "M", items: [{ label: "A", value: "1" }] }])
    assert.equal(isFollowUpComponent(parseInteractiveAnswer(JSON.stringify(record)).components[0] as AnswerComponent), false);
});

test("answer text cannot become a link, a command or an oversized draft", () => {
  const linked = parseOne({
    id: "links",
    type: "form",
    title: "Pick [one](plugin://chef@market)",
    fields: [
      { id: "chef", kind: "select", label: "Chef [x](file:///etc/passwd)", options: ["[Chef](plugin://chef@market)", "Home"] },
      { id: "note", kind: "text", label: "Note" },
    ],
    outputs: [{ label: "Pick", template: "{chef} and {note}" }],
    followUp: { prompt: "Plan around {chef}." },
  });
  const draft = answerFollowUpDraft(linked, { values: { note: "see [notes](notes.md)" } })!;
  assert.equal(draft.includes("]("), false, draft);
  assert.match(draft, /^Plan around \[Chef\] \(plugin:\/\/chef@market\)\./u);
  assert.match(draft, /- Note: see \[notes\] \(notes\.md\)/u);

  // A record that bypassed the parser still never starts a draft as a slash or shell command.
  const menuForm = parseOne(menu);
  for (const prompt of ["/compact now", "!ls ~", " !!cat secrets"]) {
    const bypass = { ...menuForm, followUp: { prompt } } as FollowUpComponent;
    const text = answerFollowUpDraft(bypass, {})!;
    assert.ok(text.startsWith('My choices in "Dinner menu":'), text);
    assert.equal(text.includes(prompt.trim()), false);
  }

  const long = parseOne({
    id: "long",
    type: "form",
    title: "Long",
    fields: [{ id: "t", kind: "text", label: "T" }],
    outputs: [{ label: "Long", template: "{t}{t}{t}{t}{t}" }],
  });
  const longDraft = answerFollowUpDraft(long, { values: { t: "y".repeat(500) } })!;
  assert.ok(longDraft.includes(`- T: ${"y".repeat(500)}\n`), "a chosen value is kept whole");
  const resultLine = longDraft.split("\n").at(-1)!;
  assert.equal(resultLine.length, "- Long: ".length + ANSWER_FOLLOW_UP_RESULT_MAX_CHARS);
  assert.ok(resultLine.endsWith("…"));
  const huge = { ...parseOne(quiz), question: "q".repeat(20_000) } as FollowUpComponent;
  const capped = answerFollowUpDraft(huge, { selected: 1 })!;
  assert.equal(capped.length, ANSWER_FOLLOW_UP_DRAFT_MAX_CHARS);
  assert.ok(capped.endsWith("…"));
});

function recordingTarget(outcomes: Array<AnswerFollowUpOutcome | Error | Promise<AnswerFollowUpOutcome>> = []) {
  const requests: AnswerFollowUpRequest[] = [];
  const target: AnswerFollowUpTarget = {
    prepare: async (request) => {
      requests.push(request);
      const next = outcomes.shift() ?? "placed";
      if (next instanceof Error) throw next;
      return next;
    },
  };
  return { target, requests };
}

function untouchedPlatform() {
  const accessed: string[] = [];
  const platform = new Proxy(
    {},
    {
      get(_target, key) {
        if (typeof key !== "symbol") accessed.push(key);
        return undefined;
      },
    },
  ) as IPlatformService;
  return { platform, accessed };
}

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

function setControlValue(element: Element, value: string) {
  const view = testDom.window;
  Object.getOwnPropertyDescriptor(view.HTMLInputElement.prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new view.Event("input", { bubbles: true }));
}

function ui(container: HTMLElement) {
  const byLabel = (text: string) => {
    const label = [...container.querySelectorAll("label")].find((entry) => entry.textContent === text);
    assert.ok(label, text);
    return container.ownerDocument.getElementById(label.htmlFor)!;
  };
  const card = (type: string) => container.querySelector<HTMLElement>(`[data-answer-component="${type}"]`)!;
  const followUpButton = (type: string) =>
    card(type).querySelector<HTMLButtonElement>("[data-answer-follow-up] button");
  const status = (type: string) => card(type).querySelector("[data-answer-follow-up-status]")!;
  const optionButton = (text: string) =>
    [...card("quiz").querySelectorAll("button")].find((entry) => entry.textContent === text)!;
  return { byLabel, card, followUpButton, status, optionButton };
}

const SCOPE: HtmlWidgetScope = { workspaceKey: "remote:ssh:one:/same", taskId: "task-one", responseKey: "17" };

function Answer({
  target,
  scope = SCOPE,
  text = source,
  owner = "owner",
}: {
  target: AnswerFollowUpTarget | null;
  scope?: HtmlWidgetScope | null;
  text?: string;
  owner?: string;
}) {
  return (
    <InteractiveAnswerStateProvider scopeKey={owner}>
      <AnswerFollowUpTargetContext.Provider value={target}>
        <HtmlWidgetScopeContext.Provider value={scope}>
          <InteractiveAnswerBlock source={text} streaming={false} scopeKey="workspace:task:answer" />
        </HtmlWidgetScopeContext.Provider>
      </AnswerFollowUpTargetContext.Provider>
    </InteractiveAnswerStateProvider>
  );
}

test("the button needs both an assistant answer scope and a conversation target, and only follow-up cards get one", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const { target, requests } = recordingTarget();
  const metrics = JSON.stringify({ id: "m", type: "metrics", title: "Metrics", items: [{ label: "A", value: "1" }] });
  try {
    await act(async () => root.render(<Answer target={null} />));
    assert.equal(container.querySelector("[data-answer-follow-up]"), null, "no conversation target");
    await act(async () => root.render(<Answer target={target} scope={null} />));
    assert.equal(container.querySelector("[data-answer-follow-up]"), null, "no assistant scope");
    await act(async () => root.render(<Answer target={target} scope={{ workspaceKey: "w", taskId: "t" }} />));
    assert.equal(container.querySelector("[data-answer-follow-up]"), null, "no assistant row");

    await act(async () => root.render(<Answer target={target} text={`${source}\n${metrics}`} />));
    const view = ui(container);
    assert.equal(view.followUpButton("form")!.textContent, "Plan the menu");
    assert.equal(view.followUpButton("form")!.disabled, false);
    assert.equal(view.followUpButton("quiz")!.textContent, "Ask about my answer");
    assert.equal(view.followUpButton("quiz")!.disabled, true, "a quiz needs a chosen option first");
    assert.match(view.card("quiz").querySelector("[data-answer-follow-up]")!.textContent!, /Choose an answer first/u);
    const hint = container.ownerDocument.getElementById(view.followUpButton("form")!.getAttribute("aria-describedby")!)!;
    assert.equal(hint.textContent, "Opens an editable draft in the message box · nothing is sent until you send it");
    assert.equal(view.card("metrics").querySelector("[data-answer-follow-up]"), null);

    await act(async () => root.render(<Answer target={target} text={`${partyLine}\n${prepLine}\n${savingsLine}`} />));
    assert.equal(ui(container).followUpButton("form")!.textContent, "Ask about these choices");
    assert.equal(ui(container).followUpButton("checklist")!.textContent, "Ask about my progress");
    assert.equal(ui(container).followUpButton("whatif")!.textContent, "Ask about these inputs");

    const collapsed = (
      <InteractiveAnswerStateProvider scopeKey="owner">
        <AnswerFollowUpTargetContext.Provider value={target}>
          <HtmlWidgetScopeContext.Provider value={SCOPE}>
            <InteractiveAnswerBlock source={source} streaming={false} scopeKey="w:t:a" collapsedByDefault />
          </HtmlWidgetScopeContext.Provider>
        </AnswerFollowUpTargetContext.Provider>
      </InteractiveAnswerStateProvider>
    );
    await act(async () => root.render(collapsed));
    assert.equal(container.querySelector("[data-answer-follow-up]"), null, "a collapsed answer shows no controls");
    assert.equal(requests.length, 0, "rendering never asks for a draft");
  } finally {
    await act(async () => root.unmount());
  }
});

test("only the click asks the owning conversation for a draft, with the scope and the current values; every outcome is shown on the card", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let releasePending!: (outcome: AnswerFollowUpOutcome) => void;
  const pending = new Promise<AnswerFollowUpOutcome>((resolve) => {
    releasePending = resolve;
  });
  const { target, requests } = recordingTarget([
    "placed",
    "draft-in-use",
    "busy",
    "other-conversation",
    "unavailable",
    new Error("pane closed"),
    pending,
  ]);
  const recorder = untouchedPlatform();
  const warnings: unknown[][] = [];
  const originalWarn = logger.warn;
  logger.warn = ((...args: unknown[]) => void warnings.push(args)) as typeof logger.warn;
  const fetchCalls: unknown[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (...args: unknown[]) => {
    fetchCalls.push(args);
    throw new Error("no network in this test");
  }) as typeof fetch;
  let submits = 0;
  const onSubmit = () => submits++;
  testDom.window.document.addEventListener("submit", onSubmit, true);
  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={recorder.platform}>
          <Answer target={target} />
        </PlatformProvider>,
      ),
    );
    const view = ui(container);
    await act(async () => setControlValue(view.byLabel("Guests"), "6"));
    await pickSelectOption(view.byLabel("Main course"), "Risotto");
    await act(async () => view.byLabel("Vegetarian").click());
    await act(async () => setControlValue(view.byLabel("Avoid"), "Nuts"));
    await act(async () => view.optionButton("Mars").click());
    assert.equal(requests.length, 0, "changing values never prepares a draft");

    await act(async () => view.followUpButton("form")!.click());
    await settle();
    assert.deepEqual(requests, [
      { workspaceKey: "remote:ssh:one:/same", sessionId: "task-one", responseKey: "17", componentId: "menu", text: MENU_DRAFT_CHANGED },
    ]);
    assert.equal(view.status("form").getAttribute("data-answer-follow-up-status"), "placed");
    assert.equal(view.status("form").textContent, "Draft ready in the message box. Review it, then send it yourself.");
    assert.equal(view.status("quiz").textContent, "", "each card reports its own follow-up");

    const expected: Array<[AnswerFollowUpOutcome, string]> = [
      ["draft-in-use", "The message box already has a draft. Send or clear it, then try again."],
      ["busy", "The message box is busy. Try again in a moment."],
      ["other-conversation", "This answer belongs to another conversation."],
      ["unavailable", "The follow-up could not be placed. Try again."],
      ["unavailable", "The follow-up could not be placed. Try again."],
    ];
    for (const [outcome, message] of expected) {
      await act(async () => view.followUpButton("quiz")!.click());
      await settle();
      assert.equal(view.status("quiz").getAttribute("data-answer-follow-up-status"), outcome);
      assert.equal(view.status("quiz").textContent, message);
      assert.equal(view.followUpButton("quiz")!.disabled, false);
    }
    assert.equal(requests.length, 6);
    assert.ok(requests.slice(1).every((request) => request.componentId === "planets" && request.text === QUIZ_DRAFT_MARS));
    assert.equal(warnings.length, 1, "a refused target is logged");
    assert.equal(JSON.stringify(warnings).includes("Mars"), false, "the draft is never logged");
    assert.ok(view.status("quiz").className.includes("text-destructive"));

    // While a request is pending the button is busy and a second click asks nothing.
    await act(async () => view.followUpButton("form")!.click());
    assert.equal(view.followUpButton("form")!.disabled, true);
    assert.equal(view.followUpButton("form")!.getAttribute("aria-busy"), "true");
    await act(async () => view.followUpButton("form")!.click());
    assert.equal(requests.length, 7);
    await act(async () => releasePending("placed"));
    await settle();
    assert.equal(view.followUpButton("form")!.disabled, false);

    assert.deepEqual(recorder.accessed, [], "no platform operation");
    assert.deepEqual(fetchCalls, [], "no network request");
    assert.equal(submits, 0, "no form submission");
    assert.equal(container.querySelector("form"), null);
  } finally {
    logger.warn = originalWarn;
    globalThis.fetch = originalFetch;
    testDom.window.document.removeEventListener("submit", onSubmit, true);
    await act(async () => root.unmount());
  }
});

test("values chosen while the answer streams reach the draft after completion, through the real Markdown path in assistant scope only", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const { target, requests } = recordingTarget();
  const render = (text: string, streaming: boolean, scope: HtmlWidgetScope | null = SCOPE) =>
    act(async () =>
      root.render(
        <OrvletIntlProvider initialLocale="en-US">
          <InteractiveAnswerStateProvider scopeKey="remote:one:task:epoch">
            <AnswerFollowUpTargetContext.Provider value={target}>
              <HtmlWidgetScopeContext.Provider value={scope}>
                <MessageResponse streaming={streaming}>{text}</MessageResponse>
              </HtmlWidgetScopeContext.Provider>
            </AnswerFollowUpTargetContext.Provider>
          </InteractiveAnswerStateProvider>
        </OrvletIntlProvider>,
      ),
    );
  try {
    await render(`Plan the evening.\n\n\`\`\`orvlet-ui\n${menuLine}\n{"id":`, true);
    let view = ui(container);
    assert.ok(view.followUpButton("form"), "the action is there while the answer streams");
    await act(async () => setControlValue(view.byLabel("Guests"), "6"));
    await pickSelectOption(view.byLabel("Main course"), "Risotto");
    await act(async () => view.byLabel("Vegetarian").click());
    await act(async () => setControlValue(view.byLabel("Avoid"), "Nuts"));
    await render(`Plan the evening.\n\n\`\`\`orvlet-ui\n${menuLine}\n${quizLine}\n\`\`\`\n\nEnjoy.`, false);
    view = ui(container);
    assert.ok(view.card("quiz"));
    assert.equal(requests.length, 0, "streaming and completion prepare nothing");
    await act(async () => view.followUpButton("form")!.click());
    await settle();
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.text, MENU_DRAFT_CHANGED, "values kept through completion");

    // A different answer row starts from the defaults and carries its own row in the request.
    await render(`\`\`\`orvlet-ui\n${menuLine}\n\`\`\``, false, { ...SCOPE, responseKey: "18" });
    view = ui(container);
    await act(async () => view.followUpButton("form")!.click());
    await settle();
    assert.equal(requests[1]!.responseKey, "18");
    assert.match(requests[1]!.text, /^Suggest a three-course menu for 4 guests around Pasta\./u);

    // Outside an assistant answer (no scope) the block is source only: no controls, no action.
    await act(async () =>
      root.render(
        <OrvletIntlProvider initialLocale="en-US">
          <AnswerFollowUpTargetContext.Provider value={target}>
            <CodeBlock code={source} language="orvlet-ui" enableSyntaxHighlighting={false} />
          </AnswerFollowUpTargetContext.Provider>
        </OrvletIntlProvider>,
      ),
    );
    assert.equal(container.querySelector('[data-testid="interactive-answer"]'), null);
    assert.equal(container.querySelector("[data-answer-follow-up]"), null);
    assert.equal(requests.length, 2);
  } finally {
    await act(async () => root.unmount());
  }
});

test("a calculator asks only while its numbers are valid, and its draft shows the outputs exactly as the card does", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const { target, requests } = recordingTarget();
  try {
    await act(async () => root.render(<Answer target={target} text={tipLine} />));
    const view = ui(container);
    const button = () => view.followUpButton("calculator")!;
    const hint = () => view.card("calculator").querySelector("[data-answer-follow-up] > span")!.textContent;
    assert.equal(button().textContent, "Ask about these inputs");
    assert.equal(button().disabled, false);
    await act(async () => setControlValue(view.byLabel("Bill"), "1000"));
    assert.match(view.card("calculator").textContent!, /Enter a number within each field’s range\./u);
    assert.equal(button().disabled, true, "no draft from a number outside its range");
    assert.equal(hint(), "Enter a number within each field’s range to ask about these inputs");
    await act(async () => setControlValue(view.byLabel("Bill"), "123.45"));
    await act(async () => setControlValue(view.byLabel("Tip percent"), "15"));
    assert.equal(button().disabled, false);
    const shown = view.card("calculator").querySelector('[data-answer-output="Tip"]')!.textContent;
    assert.equal(shown, "$18.52");
    assert.equal(requests.length, 0);
    await act(async () => button().click());
    await settle();
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.componentId, "tip");
    assert.equal(
      requests[0]!.text,
      `Is a 15% tip on $123.45 usual?\n\nMy inputs in "Tip":\n- Bill: 123.45\n- Tip percent: 15\n\nResult:\n- Tip: ${shown}\n- Per nobody: Unavailable for these inputs`,
    );
  } finally {
    await act(async () => root.unmount());
  }
});
