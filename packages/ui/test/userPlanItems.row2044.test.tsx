import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { UserPlanItems, dropPromotedUserItems } from "../src/v4/UserPlanItems.js";
const document = testDom.window.document;

function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
}
async function addItem(root: ReturnType<typeof createRoot>, props: { agentIdle: boolean; questionPending: boolean; taskId: string }, sent: string[]) {
  await act(async () =>
    root.render(<UserPlanItems workspaceKey="w" agentTitles={[]} send={async (t) => { sent.push(t); return true; }} {...props} />),
  );
  await act(async () => {
    [...document.querySelectorAll("button")].find((b) => b.textContent === "Add a plan item")!.click();
  });
  await act(async () => type(document.querySelector("input")!, "Update docs"));
  await act(async () => {
    [...document.querySelectorAll("button")].find((b) => b.textContent === "Add")!.click();
  });
}

test("idle agent: item stored with You badge and sent now; busy or question pending: stored only", async () => {
  const root = createRoot(document.getElementById("root")!);
  const sent: string[] = [];
  try {
    await addItem(root, { agentIdle: true, questionPending: false, taskId: "t1" }, sent);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /Update docs/);
    assert.match(document.body.textContent ?? "", /YouUpdate docs/);
    await addItem(root, { agentIdle: false, questionPending: false, taskId: "t2" }, sent);
    await addItem(root, { agentIdle: true, questionPending: true, taskId: "t3" }, sent);
    assert.equal(sent.length, 1);
    assert.match(document.body.textContent ?? "", /Update docs/);
  } finally {
    await act(async () => root.unmount());
  }
});
test("an item the agent started a step for is promoted out of the user list", () => {
  const items = [{ id: "a", title: "Update docs", status: "pending" as const, origin: "user" as const }];
  assert.deepEqual(dropPromotedUserItems(items, ["update DOCS"]), []);
  assert.equal(dropPromotedUserItems(items, ["Other"]).length, 1);
});
