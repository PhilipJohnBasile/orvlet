// Capabilities, not names (specs/multi-ai-chat.md): the composer, the timeline and the runtime's turn
// code never compare against a provider or agent name, and only resolveSessionAi reads
// config.externalAgent to decide behavior.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const NAMES = /[=!]==\s*["'`](claude[\w-]*|codex|gemini|goose|opencode|anthropic|openai|ollama|apple[\w-]*|orvlet-engine)["'`]/;
const ROOTS = ["packages/ui/src/v4", "apps/orvlet-cli/packages/core/src/runtime/methods"];

async function sources(root) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name));
}

test("no behavior compares a provider or agent name", async () => {
  const hits = [];
  for (const root of ROOTS) {
    for (const file of await sources(root)) {
      const lines = (await readFile(file, "utf8")).split("\n");
      lines.forEach((line, index) => {
        if (NAMES.test(line)) hits.push(`${file}:${index + 1}: ${line.trim()}`);
      });
    }
  }
  assert.deepEqual(hits, []);
});

test("behavior reads capabilities, not the presence of an external agent", async () => {
  const pane = await readFile("packages/ui/src/v4/SessionPane.tsx", "utf8");
  assert.doesNotMatch(pane, /Boolean\(snapshot\?\.config\.externalAgent\)\s*;/);
  assert.doesNotMatch(pane, /!snapshot\?\.config\.externalAgent/);
  const composer = await readFile("packages/ui/src/v4/ConversationComposer.tsx", "utf8");
  assert.doesNotMatch(composer, /Boolean\(sessionExternalAgent\)/);
  for (const file of ["methods/mcp.ts", "denied-action-retry-turn.ts", "turn-briefs/generation.ts"]) {
    const source = await readFile(`apps/orvlet-cli/packages/core/src/runtime/${file}`, "utf8");
    assert.doesNotMatch(source, /(this|runtime)\.externalAgent\b/, file);
  }
});
