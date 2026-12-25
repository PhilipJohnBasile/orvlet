import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { REMOTE_CONTROL_APP_JS } from "../packages/desktop/src/main/remoteControl/remoteControlWebScript.ts";

function openPage(url: string, pending = false) {
  const dom = new JSDOM('<div id="app"></div>', { url, runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  const posts: Array<{ path: string; body: unknown }> = [];
  const reads: string[] = [];
  window.scrollTo = () => undefined;
  window.localStorage.setItem("orvlet-remote-control-token", "fixture-token");
  if (pending) window.localStorage.setItem("orvlet-remote-control-pending", JSON.stringify([
    { taskId: "task-1", text: "Waiting reply", clientRequestId: "stable-fixture-id", at: 1 },
  ]));
  const response = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  (window as unknown as { fetch: unknown }).fetch = async (input: string, options?: { method?: string; body?: string }) => {
    const path = input.replace("/api/v1/", "");
    if (options?.method === "POST") {
      posts.push({ path, body: JSON.parse(options.body ?? "null") });
      return response({ outcome: "done" });
    }
    reads.push(path);
    if (path === "session") return response({ device: { id: "device-1" }, host: { name: "Fixture Mac" }, grant: { scopes: ["orchestration:operate"] } });
    if (path === "tasks") return response({ version: 1, tasks: [{ taskId: "task-1", title: "Fixture task", project: "Fixture project", status: "done", since: 1 }] });
    if (path === "tasks/task-1?answerQuestions=0") return response({ version: 1, state: "ready", detail: {
      taskId: "task-1", title: "Fixture task", status: "done", canReply: true, canStop: false, items: [], pending: null,
    } });
    if (path.includes("?after=")) return new Promise<never>(() => {});
    if (path === "start-options") return response({ projects: [{ id: "project-1", name: "Fixture project" }], models: [] });
    if (path === "artifacts") return response({ artifacts: [] });
    if (path === "pull-requests") return response({ pullRequests: [{ key: "project~1", repository: "fixture/repo", number: 1, title: "Fixture PR", state: "open", author: "fixture", updatedAt: "2026-11-07T00:00:00Z" }] });
    throw new Error(`Unexpected fixture route: ${path}`);
  };
  window.eval(REMOTE_CONTROL_APP_JS);
  return { dom, posts, reads };
}

async function settle(until: () => boolean) {
  for (let index = 0; index < 60; index += 1) {
    if (until()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("Session startup did not restore its continuation");
}

test("authenticated startup reopens the URL-selected task without sending a command", async () => {
  const { dom, posts } = openPage("https://fixture.local/#/tasks/task-1");
  try {
    await settle(() => !!dom.window.document.querySelector("#reply"));
    assert.equal(dom.window.location.hash, "#/tasks/task-1");
    assert.equal(posts.length, 0);
  } finally { dom.window.close(); }
});

test("share-target startup keeps a draft without submitting it", async () => {
  const { dom, posts } = openPage("https://fixture.local/?text=Shared%20fixture");
  try {
    await settle(() => !!dom.window.document.querySelector("#prompt"));
    assert.equal((dom.window.document.querySelector("#prompt") as HTMLTextAreaElement).value, "Shared fixture");
    assert.equal(dom.window.location.hash, "#/new");
    assert.equal(posts.length, 0);
  } finally { dom.window.close(); }
});

test("authenticated startup retries a pending reply once with its original request identity", async () => {
  const { dom, posts } = openPage("https://fixture.local/#/tasks/task-1", true);
  try {
    await settle(() => posts.length === 1 && !!dom.window.document.querySelector("#reply"));
    assert.deepEqual(posts, [{ path: "tasks/task-1/actions", body: { action: "reply", text: "Waiting reply", clientRequestId: "stable-fixture-id" } }]);
    assert.deepEqual(JSON.parse(dom.window.localStorage.getItem("orvlet-remote-control-pending") ?? "null"), []);
  } finally { dom.window.close(); }
});

test("the task list retains PR cards, limits and local filtering controls", async () => {
  const { dom, posts, reads } = openPage("https://fixture.local/#/tasks");
  try {
    await settle(() => !!dom.window.document.querySelector("#task-search") && !!dom.window.document.querySelector("[data-pr-key]"));
    assert.ok(dom.window.document.querySelector("#open-limits"));
    const before = reads.length;
    const search = dom.window.document.querySelector("#task-search") as HTMLInputElement;
    search.value = "no matching task";
    search.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    assert.equal(dom.window.document.querySelectorAll("ul.tasks button.task:not([data-pr-key]):not([data-artifact-id])").length, 0);
    assert.equal(dom.window.document.querySelector("#task-summary")?.textContent, "0 of 1 tasks");
    assert.ok(dom.window.document.querySelector("[data-pr-key]"));
    assert.equal(reads.length, before);
    assert.equal(posts.length, 0);
  } finally { dom.window.close(); }
});
