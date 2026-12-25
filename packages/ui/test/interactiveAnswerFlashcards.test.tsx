// Flashcards cards (specs/guided-study.md, "Flashcard decks").
// Run with: cd packages/ui && pnpm exec tsx --test test/interactiveAnswerFlashcards.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { DeckCreateInput } from "@orvlet/shared/learning-decks";
import { parseInteractiveAnswer } from "../src/visualization/interactiveAnswer.js";
import { flashcardsDeckInput, type FlashcardsComponent } from "../src/visualization/interactiveAnswerFlashcardsModel.js";
import { InteractiveAnswerBlock } from "../src/visualization/InteractiveAnswerBlock.js";
import { InteractiveAnswerStateProvider } from "../src/visualization/InteractiveAnswerState.js";
import { HtmlWidgetScopeContext, type HtmlWidgetScope } from "../src/visualization/HtmlWidgetBlock.js";
import type { IServiceAccessor } from "@orvlet/services";
import { ServiceProvider } from "../src/hooks/useServices.js";

const source = readFileSync(new URL("../../../tests/fixtures/learning-flashcards.jsonl", import.meta.url), "utf8").trim();
const card = parseInteractiveAnswer(source).components[0] as FlashcardsComponent;

test("the fixture parses; invalid citations and shapes are refused with their path", () => {
  assert.equal(card.type, "flashcards");
  const base = JSON.parse(source) as { sources: Array<Record<string, unknown>>; cards: Array<Record<string, unknown>> };
  const broken = (change: (copy: typeof base) => void) => {
    const copy = structuredClone(base);
    change(copy);
    return parseInteractiveAnswer(JSON.stringify(copy)).errors.join(" ");
  };
  assert.match(broken((copy) => { copy.cards[0]!.source = "nope"; }), /cards\.0\.source/u);
  assert.match(broken((copy) => { delete copy.cards[0]!.source; }), /quote needs its source/u);
  assert.match(broken((copy) => { copy.sources[0]!.path = "../secret.txt"; }), /sources\.0\.path/u);
  assert.match(broken((copy) => { copy.sources[0]!.path = "/etc/hosts"; }), /sources\.0\.path/u);
  assert.match(broken((copy) => { copy.cards[1]!.id = "c1"; }), /Duplicate card ID/u);
  assert.match(broken((copy) => { copy.cards = []; }), /cards/u);
  assert.match(broken((copy) => { copy.cards[0]!.url = "x"; }), /unexpected "url"/u);
  assert.deepEqual(flashcardsDeckInput(card), { title: "Plant basics", sources: card.sources, cards: card.cards } satisfies DeckCreateInput);
});

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

function renderCard(root: ReturnType<typeof createRoot>, scope: HtmlWidgetScope | null, learningService: unknown) {
  return act(async () =>
    root.render(
      <ServiceProvider services={{ learningService } as IServiceAccessor}>
        <InteractiveAnswerStateProvider scopeKey="owner">
          <HtmlWidgetScopeContext.Provider value={scope}>
            <InteractiveAnswerBlock source={source} streaming={false} scopeKey="workspace:task:answer" />
          </HtmlWidgetScopeContext.Provider>
        </InteractiveAnswerStateProvider>
      </ServiceProvider>,
    ),
  );
}

test("local practice flips, marks and shows the citation; Save as deck sends exactly the card once", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: unknown[] = [];
  const service = {
    createDeck: async (request: unknown) => {
      calls.push(request);
      return { id: "deck-0123456789abcdef", title: "Plant basics" };
    },
  };
  const button = (text: string) => [...container.querySelectorAll<HTMLButtonElement>("button")].find((entry) => entry.textContent === text);
  const scope: HtmlWidgetScope = { workspaceKey: "/work/p", taskId: "task-1", responseKey: "7", workspacePath: "/work/p" };
  try {
    await renderCard(root, scope, service);
    await settle();
    const face = () => container.querySelector<HTMLElement>("[data-flashcards-face]")!;
    assert.equal(face().dataset.flashcardsFace, "front");
    assert.equal(button("I knew it")!.disabled, true, "mark after flipping");
    await act(async () => face().click());
    assert.match(face().textContent!, /Sugar and oxygen/u);
    assert.match(container.querySelector("[data-flashcards-citation]")!.textContent!, /Plant notes \(notes\/plants\.txt\) — “into sugar and oxygen”/u);
    await act(async () => button("I knew it")!.click());
    assert.match(container.textContent!, /Card 2 of 3 · Known 1 · Missed 0/u);
    assert.equal(calls.length, 0, "practice saves nothing");
    await act(async () => button("Save as deck")!.click());
    await settle();
    assert.deepEqual(calls, [{ workspacePath: "/work/p", taskId: "task-1", deck: flashcardsDeckInput(card) }]);
    assert.match(container.querySelector("[data-flashcards-status]")!.textContent!, /Saved as the deck "Plant basics"/u);
    assert.ok(button("Open saved deck"), "a saved card offers its deck instead of saving again");
    assert.equal(button("Save as deck"), undefined);
  } finally {
    await act(async () => root.unmount());
  }
});

test("no Save as deck without a local assistant scope or the service", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const service = { createDeck: async () => assert.fail("must not save") };
  const hasSave = () => [...container.querySelectorAll("button")].some((entry) => entry.textContent === "Save as deck");
  try {
    await renderCard(root, null, service);
    assert.equal(hasSave(), false, "no scope");
    await renderCard(root, { workspaceKey: "k", taskId: "t", responseKey: "1", workspacePath: "/p" }, undefined);
    assert.equal(hasSave(), false, "no service");
    await renderCard(root, { workspaceKey: "remote:h", taskId: "t", responseKey: "1", workspacePath: "/p", workspaceIdentity: "remote:h" }, service);
    assert.equal(hasSave(), false, "remote identity");
    await renderCard(root, { workspaceKey: "/p", taskId: "t", responseKey: "1", workspacePath: "/p", workspaceRemoteSessionId: "s" }, service);
    assert.equal(hasSave(), false, "remote session");
    await renderCard(root, { workspaceKey: "/p", taskId: "t", workspacePath: "/p" }, service);
    assert.equal(hasSave(), false, "not an assistant row");
  } finally {
    await act(async () => root.unmount());
  }
});
