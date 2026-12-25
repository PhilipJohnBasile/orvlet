import assert from "node:assert/strict";
import { test } from "node:test";
import { exportThemeJson, themeJsonWithToken } from "../src/lib/themeInspector.js";

test("row 3148: choosing a token writes it into the right appearance of the editor JSON", () => {
  const draft = JSON.stringify({ name: "Mine", light: { background: "#ffffff" } });
  const next = JSON.parse(themeJsonWithToken(draft, "dark", "surface", "rgb(10, 10, 10)"));
  assert.equal(next.name, "Mine");
  assert.deepEqual(next.light, { background: "#ffffff" });
  assert.deepEqual(next.dark, { surface: "rgb(10, 10, 10)" });
  const fromEmpty = JSON.parse(themeJsonWithToken("not json", "light", "card", "#fff"));
  assert.equal(fromEmpty.name, "My theme");
  assert.deepEqual(fromEmpty.light, { card: "#fff" });
});

test("row 3148: export is pretty JSON or null when the draft is broken", () => {
  assert.equal(exportThemeJson('{"name":"A","light":{"card":"#fff"}}'), '{\n  "name": "A",\n  "light": {\n    "card": "#fff"\n  }\n}\n');
  assert.equal(exportThemeJson("{"), null);
});
