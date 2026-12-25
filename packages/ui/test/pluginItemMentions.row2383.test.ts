import assert from "node:assert/strict";
import test from "node:test";
import { buildPluginItemMentions } from "../src/mentions/providers/pluginItemMentions.js";

const sources = [
  { pluginId: "notes@m", pluginName: "Notes", enabled: true, mentionItems: [
    { id: "a", title: "Roadmap", description: "plan", content: "body" },
    { id: "", title: "bad" },
  ] },
  { pluginId: "off@m", pluginName: "Off", enabled: false, mentionItems: [{ id: "x", title: "Roadmap" }] },
];

test("searches enabled plugin items and names the plugin in the attachment", () => {
  const items = buildPluginItemMentions(sources, "road");
  assert.equal(items.length, 1);
  assert.equal(items[0]!.markdown, "[@Notes: Roadmap](plugin-item://notes%40m/a)");
  assert.equal(items[0]!.value, "body");
});

test("empty query lists valid items only; no match returns none", () => {
  assert.equal(buildPluginItemMentions(sources, "").length, 1);
  assert.equal(buildPluginItemMentions(sources, "zzz").length, 0);
});
