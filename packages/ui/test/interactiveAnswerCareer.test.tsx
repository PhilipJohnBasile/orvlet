// Career cards (specs/career-evidence.md, "Suggestions from answers", row 1533).
// Run with: cd packages/ui && pnpm exec tsx --test test/interactiveAnswerCareer.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { parseInteractiveAnswer } from "../src/visualization/interactiveAnswer.js";
import { careerComponentSuggestion, type CareerComponent } from "../src/visualization/interactiveAnswerCareerModel.js";
import { InteractiveAnswerBlock } from "../src/visualization/InteractiveAnswerBlock.js";
import { InteractiveAnswerStateProvider } from "../src/visualization/InteractiveAnswerState.js";
import { HtmlWidgetScopeContext } from "../src/visualization/HtmlWidgetBlock.js";
import { createTestSettingsServices } from "./providerTestHarness.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { addProjectAuthoringListener, type ProjectAuthoringRequest } from "../src/project-authoring/projectAuthoringRequests.js";

const source = readFileSync(new URL("../../../tests/fixtures/career-card.jsonl", import.meta.url), "utf8").trim();
const card = parseInteractiveAnswer(source).components[0] as CareerComponent;

test("the fixture parses; invalid shapes are refused with their path", () => {
  assert.equal(card.type, "career");
  assert.equal(card.listing.criteria.length, 4);
  const base = JSON.parse(source) as Record<string, unknown>;
  const broken = (change: (copy: Record<string, unknown>) => void) => {
    const copy = structuredClone(base) as Record<string, unknown>;
    change(copy);
    return parseInteractiveAnswer(JSON.stringify(copy)).errors.join(" ");
  };
  assert.match(broken((copy) => { (copy.evidence as Array<Record<string, unknown>>)[0]!.criterion = "crit-none"; }), /criterion that is not listed/u);
  // A flattened card (listing fields at the top level, no listing object) is refused, never reshaped.
  const flattened = broken((copy) => {
    const listing = copy.listing as Record<string, unknown>;
    delete copy.listing;
    Object.assign(copy, listing);
  });
  assert.notEqual(flattened, "");
  assert.equal(parseInteractiveAnswer(JSON.stringify({ ...base, listing: undefined, title: "x" })).components.length, 0);
  assert.match(broken((copy) => { (copy.evidence as Array<Record<string, unknown>>)[0]!.source = "src-none"; }), /source that is not listed/u);
  assert.match(broken((copy) => { (copy.evidence as Array<Record<string, unknown>>)[1]!.id = "ev-python"; }), /Duplicate evidence ID/u);
  assert.match(broken((copy) => { delete (copy.listing as Record<string, unknown>).checkedOn; }), /listing\.checkedOn/u);
  const suggestion = careerComponentSuggestion(card);
  assert.deepEqual(suggestion.listing.criteria.map((criterion) => criterion.id), ["crit-python", "crit-auth", "crit-team", "crit-k8s"]);
  assert.equal(suggestion.missing?.length, 2);
});

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

test("the card shows criteria, quotes, uncertainty and missing facts, and only hands over for review", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const careerService = { connectorAvailability: async () => ({ jobsPlatforms: [], deliveryRoutes: [], note: "" }) };
  const received: ProjectAuthoringRequest[] = [];
  const remove = addProjectAuthoringListener((request) => received.push(request));
  try {
    await act(async () =>
      root.render(
        <ServiceProvider services={createTestSettingsServices({ experimentalWorkspaceTools: true }, { careerService })}>
          <InteractiveAnswerStateProvider scopeKey="owner">
            <HtmlWidgetScopeContext.Provider value={{ workspaceKey: "/p", taskId: "t", responseKey: "1", workspacePath: "/p" }}>
              <InteractiveAnswerBlock source={source} streaming={false} scopeKey="workspace:task:answer" />
            </HtmlWidgetScopeContext.Provider>
          </InteractiveAnswerStateProvider>
        </ServiceProvider>,
      ),
    );
    await settle();
    assert.equal(container.querySelectorAll("[data-career-criterion]").length, 4);
    assert.equal(container.querySelectorAll("[data-career-evidence-entry]").length, 3);
    assert.equal(container.querySelector('[data-career-evidence-entry="ev-team"]')!.getAttribute("data-uncertainty"), "partial");
    assert.match(container.querySelector('[data-career-evidence-entry="ev-team"]')!.textContent!, /Supports it in part/u);
    assert.match(container.querySelector('[data-career-evidence-entry="ev-python"]')!.textContent!, /career\/resume\.md/u);
    assert.match(container.querySelector("[data-career-missing]")!.textContent!, /No Kubernetes experience/u);
    const labels = [...container.querySelectorAll("button")].map((button) => button.textContent ?? "");
    assert.equal(labels.some((label) => /send|submit|apply|reject|hire/iu.test(label)), false, "the card has no send, submit or hiring control");
    const review = [...container.querySelectorAll("button")].find((button) => button.textContent === "Review in a career workspace")!;
    assert.ok(review, "review is offered with the service and a local scope");
    await act(async () => review.click());
    await settle();
    assert.equal(received.length, 1);
    assert.equal(received[0]!.kind, "career-workspace");
    if (received[0]!.kind === "career-workspace") {
      assert.equal(received[0]!.suggestion?.title, "Backend engineer match at Northwind");
      assert.equal(received[0]!.suggestion?.value.evidence.length, 3);
      assert.deepEqual(received[0]!.suggestion?.value.listing.criteria.map((criterion) => criterion.kind), ["required", "required", "preferred", "required"]);
    }
  } finally {
    remove();
  }
});

test("review is not offered without the service or outside a local scope", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const reviewButton = () => [...container.querySelectorAll("button")].find((button) => button.textContent === "Review in a career workspace");
  const render = (services: Partial<IServiceAccessor>, identity?: string) =>
    act(async () =>
      root.render(
        <ServiceProvider services={createTestSettingsServices({ experimentalWorkspaceTools: true }, services)}>
          <InteractiveAnswerStateProvider scopeKey="owner">
            <HtmlWidgetScopeContext.Provider value={{ workspaceKey: identity ?? "/p", taskId: "t", responseKey: "1", workspacePath: "/p", ...(identity ? { workspaceIdentity: identity } : {}) }}>
              <InteractiveAnswerBlock source={source} streaming={false} scopeKey="workspace:task:answer" />
            </HtmlWidgetScopeContext.Provider>
          </InteractiveAnswerStateProvider>
        </ServiceProvider>,
      ),
    );
  await render({});
  await settle();
  assert.equal(reviewButton(), undefined, "no service, no hand-over");
  await render({ careerService: {} as unknown as IServiceAccessor["careerService"] }, "remote:session-1");
  await settle();
  assert.equal(reviewButton(), undefined, "a remote identity never reaches the local Host's workspaces");
});
