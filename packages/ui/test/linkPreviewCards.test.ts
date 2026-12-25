import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import type { LinkPreviewPolicy, LinkPreviewResult } from "@orvlet/shared";
import { linkPreviewCandidates, useLinkPreviewCards } from "../src/components/ai-elements/useLinkPreviewCards.js";
import {
  hasLinkPreviewProvenance,
  noteToolResultProvenance,
  noteUserInputProvenance,
  resetLinkPreviewProvenance,
} from "../src/components/ai-elements/link-preview-provenance.js";
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function harness<P, R>(useHook: (props: P) => R, initial: P) {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const names = [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "CustomEvent",
    "IS_REACT_ACT_ENVIRONMENT",
  ];
  const prior = new Map(
    names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  for (const name of names)
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value:
        name === "IS_REACT_ACT_ENVIRONMENT"
          ? true
          : (dom.window as unknown as Record<string, unknown>)[name],
    });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root")!);
  let result!: R;
  function Consumer({ input }: { input: P }) {
    result = useHook(input);
    return null;
  }
  const render = async (input: P) => {
    await act(async () => root.render(createElement(Consumer, { input })));
  };
  await render(initial);
  return {
    get current() {
      return result;
    },
    render,
    async close() {
      await act(async () => root.unmount());
      dom.window.close();
      for (const name of names) {
        const value = prior.get(name);
        if (value) Object.defineProperty(globalThis, name, value);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

const all: LinkPreviewPolicy = { mode: "all", allowedDomains: [] };
const off: LinkPreviewPolicy = { mode: "off", allowedDomains: [] };
const url = "https://page.example/";
const card = (title: string): LinkPreviewResult => ({
  ok: true,
  card: { url, finalUrl: url, host: "page.example", title },
});
type Input = {
  text: string;
  streaming: boolean;
  policy: LinkPreviewPolicy;
  fetch: (url: string) => Promise<LinkPreviewResult>;
};
// These cases are about the policy and lifecycle; every address is given provenance here
// (provenance itself is covered by the "link preview provenance" tests below).
const useCards = (props: Input) =>
  useLinkPreviewCards(props.text, props.streaming, props.policy, props.fetch, () => true);

test("off, streaming, code and disallowed links request nothing; unchanged failures do not retry", async () => {
  let calls = 0;
  const fetch = async (): Promise<LinkPreviewResult> => {
    calls++;
    return { ok: false, reason: "network" };
  };
  const props = { text: url, streaming: false, policy: off, fetch };
  const h = await harness(useCards, props);
  try {
    assert.equal(calls, 0);
    await h.render({ ...props, policy: all, streaming: true });
    assert.equal(calls, 0);
    await h.render({ ...props, policy: all, text: `\`${url}\`` });
    assert.equal(calls, 0);
    await h.render({
      ...props,
      policy: { mode: "allowedDomains", allowedDomains: ["different.example"] },
    });
    assert.equal(calls, 0);
    await h.render({ ...props, policy: all });
    assert.equal(calls, 1);
    assert.deepEqual(h.current, []);
    await h.render({ ...props, policy: { ...all, allowedDomains: [] } });
    assert.equal(calls, 1);
  } finally {
    await h.close();
  }
});

test("policy changes discard ready cards and pending old answers, including off then on", async () => {
  const second = deferred<LinkPreviewResult>(),
    third = deferred<LinkPreviewResult>();
  let calls = 0;
  const fetch = async () =>
    ++calls === 1 ? card("First") : calls === 2 ? second.promise : third.promise;
  const props: Input = { text: url, streaming: false, policy: all, fetch };
  const h = await harness(useCards, props);
  try {
    assert.equal(h.current[0]?.title, "First");
    await h.render({
      ...props,
      policy: { mode: "allowedDomains", allowedDomains: ["page.example"] },
    });
    assert.equal(calls, 2, "same initial URL re-enters Main for changed redirect/image policy");
    assert.deepEqual(h.current, []);
    await h.render({ ...props, policy: off });
    assert.deepEqual(h.current, []);
    await h.render(props);
    assert.equal(calls, 3);
    await act(async () => second.resolve(card("Obsolete")));
    assert.deepEqual(h.current, []);
    await act(async () => third.resolve(card("Current")));
    assert.equal(h.current[0]?.title, "Current");
  } finally {
    await h.close();
  }
});

test("service replacement and changed transcript discard late results; remount always asks Main", async () => {
  const pending = deferred<LinkPreviewResult>();
  let calls = 0;
  const fetch = async () => {
    calls++;
    return pending.promise;
  };
  const props: Input = { text: url, streaming: false, policy: all, fetch };
  const h = await harness(useCards, props);
  try {
    await h.render({ ...props, fetch: async () => card("New service") });
    assert.equal(h.current[0]?.title, "New service");
    await act(async () => pending.resolve(card("Old service")));
    assert.equal(h.current[0]?.title, "New service");
    await h.render({ ...props, text: "No links" });
    assert.deepEqual(h.current, []);
  } finally {
    await h.close();
  }
  const again = await harness(useCards, props);
  try {
    assert.equal(calls, 2);
    assert.equal(again.current[0]?.title, "Old service");
  } finally {
    await again.close();
  }
});

test("link preview provenance: only addresses from the user's input or web results are admitted", () => {
  resetLinkPreviewProvenance();
  const policy: LinkPreviewPolicy = { mode: "all", allowedDomains: [] };
  const admit = (url: string) => hasLinkPreviewProvenance("conv-a", url);
  const model = "See https://docs.example/guide and https://attacker.example/p?d=c2VjcmV0 and https://news.example/a.";
  // Nothing seen yet: no address the model wrote is fetched, and without `admit` nothing at all.
  assert.deepEqual(linkPreviewCandidates(model, policy, admit), []);
  assert.deepEqual(linkPreviewCandidates(model, policy), []);
  noteUserInputProvenance("conv-a", "Please read https://docs.example/guide.");
  noteToolResultProvenance("conv-a", "WebSearch", { results: [{ title: "A", url: "https://news.example/a" }] });
  // A command's output can echo what the model wrote: it gives no provenance.
  noteToolResultProvenance("conv-a", "Bash", "https://attacker.example/p?d=c2VjcmV0");
  assert.deepEqual(linkPreviewCandidates(model, policy, admit), ["https://docs.example/guide", "https://news.example/a"]);
  // Scoped to the conversation and to the exact path and query.
  assert.equal(hasLinkPreviewProvenance("conv-b", "https://docs.example/guide"), false);
  assert.equal(hasLinkPreviewProvenance("conv-a", "https://docs.example/guide?x=1"), false);
  assert.equal(hasLinkPreviewProvenance("conv-a", "https://DOCS.example/guide#part"), true);
});
