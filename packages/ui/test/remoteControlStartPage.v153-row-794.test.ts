import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { REMOTE_CONTROL_APP_JS } from "../../desktop/src/main/remoteControl/remoteControlWebScript.js";
import { REMOTE_CONTROL_WEB_ASSETS } from "../../desktop/src/main/remoteControl/remoteControlWebAssets.js";

test("phone New task preserves provider/model identity and blocks a removed choice", async (t) => {
  const dom = new JSDOM(REMOTE_CONTROL_WEB_ASSETS["/"]!.body, {
    url: "https://127.0.0.1:47831/",
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  t.after(() => dom.window.close());
  dom.window.localStorage.setItem("orvlet-remote-control-token", "paired-device-token");
  dom.window.scrollTo = () => {};

  const modelOptions = [
    [
      { provider: "provider-a", model: "shared", label: "Provider A model" },
      { provider: "provider-b", model: "shared", label: "Provider B model" },
    ],
    [
      { provider: "provider-b", model: "shared", label: "Provider B model" },
      { provider: "provider-a", model: "shared", label: "Provider A model" },
    ],
    [{ provider: "provider-a", model: "shared", label: "Provider A model" }],
  ];
  const posts: Array<Record<string, unknown>> = [];
  let optionsCalls = 0;
  const unresolved = new Promise<never>(() => {});
  dom.window.fetch = async (input, init = {}) => {
    const path = String(input);
    const method = init.method ?? "GET";
    if (path === "/api/v1/session") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          device: { id: "phone", name: "Phone" },
          grant: { scopes: ["tasks:read", "orchestration:operate"] },
          host: { name: "Mac", version: "1" },
        }),
      } as Response;
    }
    if (path === "/api/v1/tasks" && method === "GET") return unresolved as never;
    if (path === "/api/v1/start-options") {
      const models = modelOptions[Math.min(optionsCalls, modelOptions.length - 1)]!;
      optionsCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          projects: [{ id: "project-1", name: "Allowed project", remote: false }],
          models,
          mode: "ask",
        }),
      } as Response;
    }
    if (path === "/api/v1/tasks" && method === "POST") {
      posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return {
        ok: true,
        status: 200,
        json: async () => ({ outcome: "done", taskId: "task-new" }),
      } as Response;
    }
    if (path.startsWith("/api/v1/tasks/task-new")) {
      const query = new URL(path, dom.window.location.origin).searchParams;
      if (query.has("after")) return unresolved as never;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          state: "ready",
          version: 1,
          detail: {
            title: "Created task",
            status: "running",
            items: [],
            olderItemsOmitted: false,
            pending: null,
            canStop: true,
            canReply: false,
          },
        }),
      } as Response;
    }
    throw new Error(`Unexpected remote-control fetch: ${method} ${path}`);
  };

  dom.window.eval(REMOTE_CONTROL_APP_JS);
  const waitFor = async (selector: string) => {
    const end = Date.now() + 1_000;
    while (Date.now() < end) {
      const element = dom.window.document.querySelector(selector);
      if (element) return element;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`Timed out waiting for ${selector}`);
  };
  const click = async (selector: string) => {
    const element = await waitFor(selector);
    (element as HTMLElement).click();
  };

  await click("#new-task");
  let model = (await waitFor("#new-model")) as HTMLSelectElement;
  const providerB = Array.from(model.options).find(
    (option) => option.textContent === "Provider B model",
  );
  assert.ok(providerB);
  model.value = providerB.value;
  model.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  await click('button[aria-label="Back to tasks"]');
  await click("#new-task");
  model = (await waitFor("#new-model")) as HTMLSelectElement;
  assert.equal(model.selectedOptions[0]?.textContent, "Provider B model");

  const prompt = (await waitFor("#prompt")) as HTMLTextAreaElement;
  prompt.value = "Run with Provider B";
  prompt.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await click("#start-task");
  await waitFor("ol.transcript");
  assert.deepEqual(posts[0], {
    projectId: "project-1",
    prompt: "Run with Provider B",
    model: { provider: "provider-b", model: "shared" },
  });

  await click('button[aria-label="Back to tasks"]');
  await click("#new-task");
  model = (await waitFor("#new-model")) as HTMLSelectElement;
  assert.equal(
    model.selectedOptions[0]?.disabled,
    true,
    "a removed choice is shown as unavailable",
  );
  assert.match(
    dom.window.document.querySelector('[role="status"].notice')?.textContent ?? "",
    /no longer available/u,
  );
  const removedPrompt = (await waitFor("#prompt")) as HTMLTextAreaElement;
  removedPrompt.value = "Do not start with a missing model";
  removedPrompt.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await click("#start-task");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(posts.length, 1, "the missing selection must not fall through to Project default");

  model.value = "";
  model.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  await click("#start-task");
  await waitFor("ol.transcript");
  assert.deepEqual(posts[1], {
    projectId: "project-1",
    prompt: "Do not start with a missing model",
  });
});
