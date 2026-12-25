import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { PlanStepper, fixRequestMessage, pathsOutsideThePlan } from "../src/v4/PlanStepper.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
const document = testDom.window.document;
const items = [
  { id: "a", content: "Parse input in parser.ts", status: "completed" as const },
  { id: "b", content: "Render", status: "pending" as const },
];
const services = { gitService: { getGitHubStatus: async () => ({}) } } as unknown as IServiceAccessor;
const text = () => document.body.textContent ?? "";
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label)!;

test("paths no step mentions are Outside the plan", () => {
  assert.deepEqual(pathsOutsideThePlan(["src/parser.ts", "src/extra.ts"], items), ["src/extra.ts"]);
  assert.match(fixRequestMessage("Render", "bad colour"), /Reopen the plan step "Render".*bad colour/);
});
test("stages, next action, review, reopen-in-place and Outside the plan render", async () => {
  const root = createRoot(document.getElementById("root")!);
  const sent: string[] = [];
  const view = () => (
    <ServiceProvider services={services}>
      <PlanStepper workspacePath="/w" taskId="t-row2068" items={items} changedPaths={["src/extra.ts"]} send={async (t) => { sent.push(t); return true; }} />
    </ServiceProvider>
  );
  try {
    await act(async () => root.render(view()));
    assert.match(text(), /Build 1\/2 · Review 0\/2 · PR —/);
    assert.match(text(), /Next: Start "Render"/);
    assert.match(text(), /Outside the plan.*src\/extra\.ts/);
    await act(async () => button("Mark reviewed").click());
    assert.match(text(), /Review 1\/2/);
    await act(async () => button("Request fix").click());
    await act(async () => {
      const input = document.querySelector<HTMLInputElement>("input[aria-label='Fix to request']")!;
      Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(input, "bad colour");
      input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    await act(async () => button("Send fix request").click());
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /Reopen the plan step "Parse input in parser.ts".*bad colour/);
    assert.equal(document.querySelector("[data-plan-step='a']")!.getAttribute("data-plan-step-status"), "in_progress");
    assert.match(text(), /Review 0\/2/);
  } finally {
    await act(async () => root.unmount());
  }
});
