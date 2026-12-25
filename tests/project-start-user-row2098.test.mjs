import assert from "node:assert/strict";
import test from "node:test";
import { answerProjectQuestion } from "./fixtures/project-start-user.row2098.mjs";

function questionSurface({ autoSubmit = false, customInput = true, losesText = false, finalPage = true } = {}) {
  const events = [];
  let visible = true;
  let value = "";
  const card = {
    elementHandle: async () => ({ dispose: async () => {} }),
    innerText: async () => "Overview: a shared plant-care tool?",
    isVisible: async () => visible,
    locator: () => ({ count: async () => Number(customInput),
      click: async () => events.push("focus answer"),
      fill: async (text) => { events.push(["answer", text]); value = losesText ? "" : text; },
      inputValue: async () => value, blur: async () => {},
    }),
    getByRole: (role, options) => {
      const node = {
        first: () => node,
        count: async () => Number(role === "option" || (options?.name === "Submit" && finalPage)),
        click: async () => {
          events.push(role === "option" ? "select" : options.name);
          if (autoSubmit || options?.name === "Submit") visible = false;
        },
      };
      return node;
    },
  };
  return { page: { locator: () => card, waitForFunction: async () => { events.push("settled"); } }, events };
}

test("native auto-submit does not attempt a vanished Continue button", async () => {
  const { page, events } = questionSurface({ autoSubmit: true });
  assert.equal(await answerProjectQuestion(page, {}, async () => {}), "sent");
  assert.deepEqual(events, ["select", "settled"]);
});

test("a correction is submitted as free text without confirming the inferred option", async () => {
  const { page, events } = questionSurface();
  assert.equal(await answerProjectQuestion(page, {}, async () => {}, "My roommate uses it too."), "sent");
  assert.deepEqual(events, ["focus answer", ["answer", "My roommate uses it too."], "Submit", "settled"]);
});

test("a surface without free text fails explicitly instead of claiming a correction", async () => {
  const { page, events } = questionSurface({ customInput: false });
  await assert.rejects(answerProjectQuestion(page, {}, async () => {}, "Correction"), /no free-text correction input/u);
  assert.deepEqual(events, []);
});

test("lost text fails before an empty answer can be submitted", async () => {
  const { page, events } = questionSurface({ losesText: true });
  await assert.rejects(answerProjectQuestion(page, {}, async () => {}, "Correction"), /lost its value/u);
  assert.equal(events.includes("Submit"), false);
});

test("a single-choice intermediate page advances once without skipping the next page", async () => {
  const { page, events } = questionSurface({ finalPage: false });
  assert.equal(await answerProjectQuestion(page, {}, async () => {}), "advanced");
  assert.deepEqual(events, ["select"]);
});

test("a sent round waits for its original card to settle", async () => {
  const { page } = questionSurface();
  let release;
  page.waitForFunction = () => new Promise(resolve => { release = resolve; });
  let finished = false;
  const pending = answerProjectQuestion(page, {}, async () => {}, "Correction").then(value => { finished = true; return value; });
  for (let i = 0; i < 20 && !release; i++) await Promise.resolve();
  assert.equal(typeof release, "function");
  assert.equal(finished, false);
  release();
  assert.equal(await pending, "sent");
});

test("research is selected by its explicit label instead of the first skip choice", async () => {
  const { page } = questionSurface({ autoSubmit: true });
  const card = page.locator();
  const original = card.getByRole;
  let chosen;
  page.getByText = (text, options) => ({ text, ...options });
  card.getByRole = (...args) => {
    const node = original(...args);
    node.filter = ({ has }) => { assert.equal(has.exact, true); chosen = has.text; return node; };
    return node;
  };
  const report = {};
  assert.equal(await answerProjectQuestion(page, report, async () => {}, undefined, "Research alternatives"), "sent");
  assert.equal(chosen, "Research alternatives");
  assert.equal(report.selectedResearchChoice, "Research alternatives");
});

test("network approval cannot precede explicit research consent", async () => {
  const { approveProjectTool } = await import("./fixtures/project-start-user.row2098.mjs");
  let clicks = 0;
  const option = { count: async () => 1, first: () => option, click: async () => { clicks++; } };
  const page = { getByTestId: () => ({ locator: () => option, innerText: async () => "WebFetch https://example.com" }) };
  await assert.rejects(approveProjectTool(page, {}, async () => {}), /before explicit research consent/);
  assert.equal(clicks, 0);
  const report = { selectedResearchChoice: "Research alternatives" };
  assert.equal(await approveProjectTool(page, report, async () => {}), true);
  assert.equal(clicks, 1);
  assert.equal(report.permissions[0].choice, "allowOnce");
});


test("a permission panel removed during read is retried without granting permission", async () => {
  const { approveProjectTool } = await import("./fixtures/project-start-user.row2098.mjs");
  const page = { getByTestId: () => ({ locator: () => ({ count: async () => 1 }),
    innerText: async () => { throw new Error("panel was removed"); } }) };
  assert.equal(await approveProjectTool(page, {}, async () => {}), false);
});

test("failed-research scenario denies only web requests through the ordinary permission surface", async () => {
  const { approveProjectTool } = await import("./fixtures/project-start-user.row2098.mjs");
  const clicked = [];
  const panel = { innerText: async () => "Allow Web Fetch?", locator: selector => ({ count: async () => 1, first() { return this; }, click: async () => clicked.push(selector) }) };
  const report = { selectedResearchChoice: "Research alternatives" };
  await approveProjectTool({ getByTestId: () => panel }, report, async () => {}, true);
  assert.deepEqual(clicked, ['[data-permission-option-kind="rejectOnce"]']);
  assert.equal(report.permissions[0].choice, "rejectOnce");
});

test("research label cannot match the Skip description", async () => {
  const { page } = questionSurface({ autoSubmit: true });
  const card = page.locator(), original = card.getByRole;
  const options = [{ label: "Skip research", description: "I don't want to research alternatives now." }, { label: "Research alternatives", description: "Find alternatives" }];
  let selected;
  page.getByText = (text, config) => ({ text, ...config });
  card.getByRole = (...args) => {
    const node = original(...args);
    node.filter = criteria => {
      selected = options.find(option => criteria.hasText ? `${option.label} ${option.description}`.toLowerCase().includes(criteria.hasText.toLowerCase()) : criteria.has.exact && option.label === criteria.has.text)?.label;
      return node;
    };
    return node;
  };
  await answerProjectQuestion(page, {}, async () => {}, undefined, "Research alternatives");
  assert.equal(selected, "Research alternatives");
});


test("successful and denied research exercise different explicit user choices", async () => {
  const { projectResearchChoice } = await import("./fixtures/project-start-user.row2098.mjs");
  assert.equal(projectResearchChoice("Research: continue?", true, false), "Keep researching");
  assert.equal(projectResearchChoice("Research: continue?", true, true), "Continue without research");
  assert.equal(projectResearchChoice("Alternatives: research?", true, false), "Research alternatives");
  assert.equal(projectResearchChoice("Alternatives: research?", false, false), "Skip research");
  assert.equal(projectResearchChoice("Review", true, false), undefined);
});


test("Keep researching preserves the original explicit network consent marker", async () => {
  const { page } = questionSurface({ autoSubmit: true });
  const card = page.locator(), original = card.getByRole;
  page.getByText = (text, config) => ({ text, ...config });
  card.getByRole = (...args) => { const node = original(...args); node.filter = () => node; return node; };
  const report = { selectedResearchChoice: "Research alternatives" };
  await answerProjectQuestion(page, report, async () => {}, undefined, "Keep researching");
  assert.equal(report.selectedResearchChoice, "Research alternatives");
});


for (const text of ["Allow Orvlet to fetch a web page?", "Allow Orvlet to search the web?"]) test(`real permission title is denied after consent: ${text}`, async () => {
  const { approveProjectTool } = await import("./fixtures/project-start-user.row2098.mjs");
  const clicked = [];
  const panel = { innerText: async () => text, locator: selector => ({ count: async () => 1, first() { return this; }, click: async () => clicked.push(selector) }) };
  const page = { getByTestId: () => panel };
  await assert.rejects(approveProjectTool(page, {}, async () => {}, true), /before explicit research consent/);
  assert.deepEqual(clicked, []);
  await approveProjectTool(page, { selectedResearchChoice: "Research alternatives" }, async () => {}, true);
  assert.deepEqual(clicked, ['[data-permission-option-kind="rejectOnce"]']);
});
