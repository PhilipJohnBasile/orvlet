// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/answerCardSkeleton.test.tsx
// Row 1946: the streaming record's slot shows an inert typed skeleton, replaced in place.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { parseInteractiveAnswer } from "../src/visualization/interactiveAnswer.js";
import { pendingCardHint } from "../src/visualization/interactiveAnswerPending.js";
import { InteractiveAnswerBlock } from "../src/visualization/InteractiveAnswerBlock.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

const TABLE = '{"id":"a","type":"table","title":"Prices","columns":["Item","Cost"],"rows":[["Tea",3]]}';

test("hints read only complete top-level type and title strings", () => {
  assert.deepEqual(pendingCardHint('{"id":"a","type":"table","title":"Pri'), { type: "table", title: null });
  assert.deepEqual(pendingCardHint('{"id":"a","type":"table","title":"Prices","col'), { type: "table", title: "Prices" });
  assert.deepEqual(pendingCardHint('{"id":"a","type":"tab'), { type: null, title: null });
  assert.deepEqual(pendingCardHint('{"items":[{"type":"x","title":"inner"}],"title":"Outer \\"q\\"'), { type: null, title: null });
  assert.deepEqual(pendingCardHint('{"items":[{"type":"x","title":"inner"}],"title":"Outer \\"q\\"","type":"steps"'), { type: "steps", title: 'Outer "q"' });
  assert.equal(pendingCardHint('{"type":"<b>Bad</b>"').type, null);
  assert.equal(pendingCardHint(`{"title":"${"x".repeat(500)}"`).title!.length, 120);
});

test("the parse exposes the hint only while pending", () => {
  assert.deepEqual(parseInteractiveAnswer(`${TABLE}\n{"id":"b","type":"quiz","title":"Q`, true).pendingCard, { type: "quiz", title: null });
  assert.deepEqual(parseInteractiveAnswer("", true).pendingCard, { type: null, title: null });
  assert.equal(parseInteractiveAnswer(TABLE, true).pendingCard, undefined);
  assert.equal(parseInteractiveAnswer(`${TABLE}\n{"id":"b`, false).pendingCard, undefined);
});

test("skeleton shows type and title, has no controls, and is replaced in place", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const render = (source: string, streaming: boolean) =>
    act(async () =>
      root.render(
        <OrvletIntlProvider locale="en-US">
          <InteractiveAnswerBlock source={source} streaming={streaming} scopeKey="skeleton" collapsedByDefault={false} />
        </OrvletIntlProvider>,
      ),
    );
  const slots = () => [...container.querySelectorAll("[data-answer-component], [data-testid='answer-card-skeleton']")].map((node) => node.getAttribute("data-answer-component") ?? "skeleton");
  try {
    await render('{"id":"q","type":"quiz","title":"Capitals","question":"Cap', true);
    const skeleton = container.querySelector<HTMLElement>('[data-testid="answer-card-skeleton"]')!;
    assert.equal(skeleton.getAttribute("role"), "status");
    assert.equal(skeleton.getAttribute("aria-label"), "Building a quiz card: Capitals…");
    assert.equal(skeleton.getAttribute("data-answer-skeleton"), "quiz");
    assert.equal(skeleton.querySelectorAll("button, input, select, textarea, a, [tabindex]").length, 0);
    assert.deepEqual(slots(), ["skeleton"]);

    await render(`${TABLE}\n{"id":"n","type":"steps","title":"Next","ite`, true);
    assert.deepEqual(slots(), ["table", "skeleton"], "the finished card keeps its place above the skeleton");
    assert.match(container.textContent!, /Building a steps card: Next…/);

    await render(`${TABLE}\n{"id":"n`, true);
    assert.match(container.querySelector('[data-testid="answer-card-skeleton"]')!.getAttribute("aria-label")!, /Building the next part…/);

    const full = `${TABLE}\n{"id":"n","type":"steps","title":"Next","items":[{"title":"One","text":"Go"}]}`;
    await render(full, true);
    assert.deepEqual(slots(), ["table", "steps"]);
    assert.equal(container.querySelector('[data-testid="answer-card-skeleton"]'), null);

    await render(`${TABLE}\n{"id":"n","type":"steps","title":"Next","items":[]}`, false);
    assert.equal(container.querySelector('[data-testid="answer-card-skeleton"]'), null);
    assert.deepEqual(slots(), ["table"]);
    assert.match(container.textContent!, /Some parts could not be displayed/);
  } finally {
    await act(async () => root.unmount());
  }
});
