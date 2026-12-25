import assert from "node:assert/strict";
import test from "node:test";
import { buildDesignPins, designPinStatus, designPinsAwaitAgent, DESIGN_PIN_POLL_MS } from "../src/design-canvas/designPins.js";

const markup = (id: string, elementId: string, over: Record<string, unknown> = {}) =>
  ({
    id,
    body: `note ${id}`,
    status: "open",
    anchor: { kind: "element", path: "design/prototype-1.html", documentKind: "markup", documentSha256: "x", target: { type: "markupElement", elementId, tag: "h1", text: "Hi" } },
    ...over,
  }) as never;

test("a pin is open, sent, applied or gone from the comment and its resolution", () => {
  assert.equal(designPinStatus({ status: "open", sentAt: undefined }, { state: "current" }), "open");
  assert.equal(designPinStatus({ status: "open", sentAt: 5 }, { state: "current" }), "sent");
  assert.equal(designPinStatus({ status: "open", sentAt: 5 }, { state: "stale" }), "applied");
  assert.equal(designPinStatus({ status: "resolved", sentAt: 5 }, { state: "current" }), "applied");
  assert.equal(designPinStatus({ status: "open", sentAt: 5 }, { state: "deleted" }), "gone");
  assert.equal(designPinStatus({ status: "open", sentAt: 5 }, { state: "current" }, true), "applied", "a revised file after the send");
  assert.equal(designPinStatus({ status: "open", sentAt: undefined }, { state: "current" }, true), "open", "an unsent pin stays open");
  assert.equal(designPinStatus({ status: "open", sentAt: undefined }, undefined), "open");
});

test("pins number only the element comments of this prototype file, in order", () => {
  const comments = [
    markup("a", "hero"),
    markup("b", "cta", { sentAt: 9 }),
    { id: "c", body: "x", status: "open", anchor: { kind: "code", path: "src/a.ts", startLine: 1, endLine: 1 } } as never,
    { ...markup("d", "other"), anchor: { kind: "element", path: "design/prototype-2.html", documentKind: "markup", documentSha256: "x", target: { type: "markupElement", elementId: "other", tag: "p", text: "" } } } as never,
  ];
  const pins = buildDesignPins(comments, "design/prototype-1.html", new Map([["b", { state: "current" as const }]]));
  assert.deepEqual(pins.map((pin) => [pin.number, pin.elementId, pin.status]), [[1, "hero", "open"], [2, "cta", "sent"]]);
});

test("the Comment-mode script reports an element id and the host parses only its own messages", async () => {
  const { parseDesignPinPick, DESIGN_PIN_SCRIPT } = await import("../src/design-canvas/DesignCommentPins.js");
  assert.equal(parseDesignPinPick('__orvlet_design_pin:{"id":"cta"}'), "cta");
  assert.equal(parseDesignPinPick('__orvlet_design_pin:{"id":""}'), null);
  assert.equal(parseDesignPinPick('__orvlet_design_pin:not json'), null);
  assert.equal(parseDesignPinPick('__orvlet_design_edit:{"id":"cta"}'), null);
  assert.match(DESIGN_PIN_SCRIPT, /__orvlet_design_pin:/u);
});

test("a pin needs you only while its comment is open and the agent replied with a question (row 2889c)", () => {
  const ask = { text: "Which green?", askedQuestion: true };
  const pins = buildDesignPins(
    [
      markup("a", "hero", { sentAt: 9, agentReply: ask }),
      markup("b", "cta", { sentAt: 9, agentReply: ask, status: "resolved" }),
      markup("c", "tagline", { sentAt: 9, agentReply: { text: "Done", askedQuestion: false } }),
      markup("d", "x", { sentAt: 9 }),
    ],
    "design/prototype-1.html",
    new Map(),
  );
  assert.deepEqual(pins.map((pin) => pin.needsYou), [true, false, false, false]);
  assert.equal(pins[0]?.agentReply, "Which green?");
});

test("pins poll only while a sent comment is unresolved (row 2889d)", () => {
  assert.equal(DESIGN_PIN_POLL_MS, 4000);
  assert.equal(designPinsAwaitAgent([]), false);
  assert.equal(designPinsAwaitAgent([{ status: "open" }]), false);
  assert.equal(designPinsAwaitAgent([{ status: "open", sentAt: "t" }]), true);
  assert.equal(designPinsAwaitAgent([{ status: "resolved", sentAt: "t" }]), false);
});
