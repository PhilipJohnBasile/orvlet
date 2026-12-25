// Row 2839: terminal://<id> links from the chat to a terminal tab.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OPEN_TERMINAL_LINK_EVENT, parseTerminalLink, requestOpenTerminalLink } from "../src/lib/terminalLink.js";
import { encodeInternalReferenceHref, resolveInternalReferenceLink } from "../src/lib/internalReferenceLinks.js";

test("a terminal link names a terminal id, nothing else", () => {
  assert.equal(parseTerminalLink("terminal://1"), "1");
  assert.equal(parseTerminalLink(" TERMINAL://abc-2_x/ "), "abc-2_x");
  for (const bad of ["terminal://", "terminal:///etc", "terminal://a b", "terminal://../x", "task://1", "https://example.com", "terminal://" + "a".repeat(65)]) {
    assert.equal(parseTerminalLink(bad), null, bad);
  }
});

test("the transcript link layer carries and resolves terminal links without a workspace", () => {
  assert.ok(encodeInternalReferenceHref("terminal://3")?.startsWith("#orvlet-ref-"));
  assert.deepEqual(resolveInternalReferenceLink("terminal://3", {}), { kind: "terminal", terminalId: "3" });
  assert.equal(resolveInternalReferenceLink("terminal://../3", {}), null);
});

test("clicking emits one open request with the id", () => {
  const seen: string[] = [];
  const listener = (event: Event) => seen.push((event as CustomEvent<{ terminalId: string }>).detail.terminalId);
  const target = new EventTarget();
  (globalThis as { window?: unknown }).window = target;
  target.addEventListener(OPEN_TERMINAL_LINK_EVENT, listener);
  requestOpenTerminalLink("7");
  assert.deepEqual(seen, ["7"]);
  delete (globalThis as { window?: unknown }).window;
});
