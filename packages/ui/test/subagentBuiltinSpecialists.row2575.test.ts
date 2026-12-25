// Row 2575: the four named built-in subagents are invocable as @-mentions, and a disabled one is not offered.
import assert from "node:assert/strict";
import test from "node:test";
import { mapSubagentsToMentionItemsForTest } from "../src/mentions/providers/subagentsMentionProvider.ts";

const builtIn = (name: string, enabled = true) =>
  ({
    id: `built-in:built-in:${name.toLowerCase()}`,
    name,
    description: `${name} specialist`,
    path: `built-in:${name}`,
    scope: "built-in" as const,
    source: "built-in" as const,
    enabled,
  });

test("Explore, Research, Review and Debug are all offered as subagent mentions", () => {
  const items = mapSubagentsToMentionItemsForTest([
    builtIn("general-purpose"),
    builtIn("Explore"),
    builtIn("Research"),
    builtIn("Review"),
    builtIn("Debug"),
  ]);
  const labels = items.map((item) => item.label);
  for (const name of ["Explore", "Research", "Review", "Debug"]) {
    assert.ok(labels.includes(name), `${name} is offered`);
  }
  assert.ok(items.every((item) => item.category === "subagents"));
});

test("a switched-off built-in is not offered", () => {
  const items = mapSubagentsToMentionItemsForTest([
    builtIn("Explore"),
    builtIn("Research", false),
    builtIn("Review"),
    builtIn("Debug"),
  ]);
  const labels = items.map((item) => item.label);
  assert.ok(!labels.includes("Research"));
  for (const name of ["Explore", "Review", "Debug"]) assert.ok(labels.includes(name));
});
