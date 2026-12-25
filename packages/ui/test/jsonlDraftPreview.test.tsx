import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
  url: "http://localhost",
});
for (const name of [
  "window",
  "document",
  "navigator",
  "Node",
  "HTMLElement",
  "Element",
  "Event",
  "MutationObserver",
  "IS_REACT_ACT_ENVIRONMENT",
]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value:
      name === "IS_REACT_ACT_ENVIRONMENT"
        ? true
        : (dom.window as unknown as Record<string, unknown>)[name],
  });
}
const { JsonlDraftPreview, isJsonlFileName } =
  await import("../src/file-editor/JsonlDraftPreview.js");
const { createRoot } = await import("react-dom/client");
test("preview stays opt-in, follows draft updates and resets on draft identity", async () => {
  assert.equal(isJsonlFileName("DATA.NDJSON"), true);
  assert.equal(isJsonlFileName("data.json"), false);
  const node = document.getElementById("root")!;
  const root = createRoot(node);
  await act(async () =>
    root.render(
      createElement(JsonlDraftPreview, {
        key: "a",
        text: '{"first":"<script>bad()</script>"}\nwrong',
        fileName: "data.jsonl",
      }),
    ),
  );
  assert.equal(node.querySelector("table"), null);
  await act(async () => node.querySelector<HTMLButtonElement>("button")!.click());
  assert.match(node.textContent ?? "", /Malformed lines: 2/u);
  assert.equal(node.querySelector("script"), null);
  await act(async () =>
    root.render(
      createElement(JsonlDraftPreview, { key: "a", text: '{"fresh":2}', fileName: "data.jsonl" }),
    ),
  );
  assert.match(node.textContent ?? "", /fresh/u);
  assert.doesNotMatch(node.textContent ?? "", /Malformed|first/u);
  await act(async () =>
    root.render(
      createElement(JsonlDraftPreview, { key: "b", text: '{"other":3}', fileName: "other.ndjson" }),
    ),
  );
  assert.equal(node.querySelector("table"), null);
  await act(async () => root.unmount());
});
test("oversize preview reports its byte limit", async () => {
  const node = document.getElementById("root")!;
  const root = createRoot(node);
  await act(async () =>
    root.render(
      createElement(JsonlDraftPreview, { text: "x".repeat(1048577), fileName: "large.jsonl" }),
    ),
  );
  await act(async () => node.querySelector<HTMLButtonElement>("button")!.click());
  assert.match(node.textContent ?? "", /limited to 1 MiB/u);
  assert.equal(node.querySelector("table"), null);
  await act(async () => root.unmount());
});

test("deep valid content reports nesting refusal rather than the byte cap", async () => {
  const node = document.getElementById("root")!;
  const root = createRoot(node);
  await act(async () =>
    root.render(
      createElement(JsonlDraftPreview, {
        text: "[".repeat(10000) + "0" + "]".repeat(10000),
        fileName: "deep.jsonl",
      }),
    ),
  );
  await act(async () => node.querySelector<HTMLButtonElement>("button")!.click());
  assert.match(node.textContent ?? "", /64 nested object or array levels/u);
  assert.doesNotMatch(node.textContent ?? "", /limited to 1 MiB/u);
  assert.equal(node.querySelector("table"), null);
  await act(async () => root.unmount());
});
