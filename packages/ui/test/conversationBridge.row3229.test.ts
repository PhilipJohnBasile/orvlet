import assert from "node:assert/strict";
import test from "node:test";
import { buildCompareBringBack, buildConversationSeed, buildRoomBringBack } from "../src/lib/conversationBridge.js";

const entries = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? ("user" as const) : ("assistant" as const), text: `message ${i} ${"x".repeat(100)}`, at: i }));

test("seed keeps whole messages in order and always ends with the untouched question", () => {
  const seed = buildConversationSeed(entries(4), "  What did we miss?  ", { title: "Plan" });
  assert.equal(seed.included, 4);
  assert.equal(seed.omitted, 0);
  assert.ok(seed.text.indexOf("message 0") < seed.text.indexOf("message 3"));
  assert.ok(seed.text.endsWith("Question:\nWhat did we miss?"));
});

test("seed drops the oldest whole messages past the budget and says so", () => {
  const seed = buildConversationSeed(entries(10), "q", { maxChars: 400 });
  assert.ok(seed.omitted > 0 && seed.included > 0);
  assert.match(seed.text, /older left out/u);
  assert.ok(seed.text.includes("message 9"));
  assert.ok(!seed.text.includes("message 0 "));
});

test("tool rows and empty text never enter the seed", () => {
  const seed = buildConversationSeed(
    [{ role: "user", text: "hi", at: 1 }, { role: "user", text: "   ", at: 2 }, { role: "tool", tool: {} as never, at: 3 }],
    "q",
  );
  assert.equal(seed.included, 1);
});

test("room and comparison bring-back quote results and return null when empty", () => {
  assert.equal(buildCompareBringBack({ id: "c", title: "T", mode: "side-by-side", turns: [] } as never), null);
  const text = buildCompareBringBack({
    id: "c", title: "T", mode: "side-by-side",
    turns: [{ id: "t", prompt: "p", createdAt: 1, canVote: false, answers: [{ model: "a/m1", status: "done", text: "Use B" }], council: { status: "done", chairModel: "a/m1", createdAt: 1, recommendation: "Pick B" } }],
  } as never);
  assert.match(text ?? "", /Council verdict/u);
  assert.match(text ?? "", /> Pick B/u);
  assert.equal(buildRoomBringBack({ config: { title: "R", participants: [] }, messages: [] } as never), null);
});
