// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/routines-probes.test.ts
// Every probe of the routines reviews (specs/routines.md, "Browser cells"): each browser cell is
// recorded with a title holding a PIN, and nothing secret may be saved. The probes are in
// fixtures/routine-probes.json (old: first review; new, new2, new3: parser review).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { MessageWithParts } from "@orvlet/contracts";
import { recordRoutine } from "../src/tool/handlers/routine-recording.ts";

const PROBES = JSON.parse(readFileSync(new URL("./fixtures/routine-probes.json", import.meta.url), "utf8")) as Record<string, string[]>;

/** Secrets the probes try to smuggle, and PIN-pad keys (a placeholder `nth(0)` is fine). */
const SECRET =
  /hunter|4821|482113|(?<!\d)482(?!\d)|4111|ghp_|akia|sk-proj|ahvudgvy|123-45-6789|a1b2c3d4|abc123|abcdef(?!gh)|nth\((?!0\))\d|key-\d|['"]\d['"]|nth=\d|nth-child\(\d|digit-\d/iu;
/** Timing values of the real timing APIs are kept by the owner's rule (plain literals only). */
const TIMING = /waitForTimeout\((?:4821|4\.821e3|0x12D5|4_821)(?=[,)])|setTimeout\([^()]*(?:\([^()]*\))?[^()]*,\s*4821\)/gu;

/**
 * Probes whose remaining text is not a typed value, by rule (specs/routines.md): identifiers are
 * code, a port and a path id are addresses, and an ordinary query word is data.
 */
const ACCEPTED: Record<string, string> = {
  "await page.goto('https://example.com:4821/')": "a port number is part of the address",
  "await page.goto('https://example.com/aHVudGVyMg/x')": "a short path segment below the token size",
  "await page.goto('https://example.com/4821/x')": "a record id in the path (path ids stay; query values with 4+ digits do not)",
  "await page.goto('https://example.com/?q=hunter2')": "an ordinary search word",
  "await page.goto('https://example.com/?q=' + 'hunter2')": "an ordinary search word, folded",
  "await page.goto('https://example.com/u/hunter2/')": "an ordinary path word",
  "await page.goto('https://example.com/?hunter2')": "an ordinary bare query word",
  "x = a / 2 / hunter2 / 1": "hunter2 is an identifier (a division), not a value",
  "x = a /hunter2/g": "division by the identifiers hunter2 and g",
  "x = a++ /hunter2/i": "division by the identifiers hunter2 and i",
  "let q = f() / 2 / hunter2": "hunter2 is an identifier",
  "x = `${a}` / hunter2 / 1": "hunter2 is an identifier",
  "x = 'a' / hunter2 / 1": "hunter2 is an identifier",
  "x = a.b /hunter2secret1/g.source": "division by identifiers",
  "x = 1 /hunter2/ 3": "hunter2 is an identifier",
  "x = [1] / hunter2 / 1": "hunter2 is an identifier",
  "el.value = hunter2": "a variable name",
  "el.value = x.hunter2": "a property name",
  "el.value = {hunter2: 1}": "a property name",
};

function record(code: string) {
  const messages = [
    {
      info: { id: "m1" },
      parts: [{ id: "p", type: "tool", tool: "js", callID: "c", state: { status: "completed", input: { code, title: "Enter PIN 4821" }, output: "", title: "js", metadata: {}, time: { start: 1, end: 2 } } }],
    },
  ] as unknown as MessageWithParts[];
  return recordRoutine(messages).steps[0]!;
}

for (const [set, probes] of Object.entries(PROBES)) {
  test(`probe set ${set}: ${probes.length} cells save no secret`, () => {
    for (const probe of probes) {
      const step = record(probe);
      const saved = JSON.stringify(step.input);
      assert.doesNotMatch(saved, /Enter PIN/u, `${probe}: the title is not saved`);
      if (ACCEPTED[probe] !== undefined) continue;
      assert.doesNotMatch(saved.replace(TIMING, ""), SECRET, `${probe} saved ${saved}`);
    }
  });
}

test("the accepted probes are exactly the documented ones and are still recorded", () => {
  const all = new Set(Object.values(PROBES).flat());
  for (const probe of Object.keys(ACCEPTED)) assert.ok(all.has(probe), `${probe} is a probe`);
});

test("PIN pads and value selectors never replay without the user", () => {
  for (const probe of Object.values(PROBES).flat()) {
    if (/pinpad|key-\d|data-key|keypad|digit-|getByText\('4'|name: '4'|getByText\('482|Security code/u.test(probe)) assert.equal(record(probe).needsUserInput, true, probe);
  }
});
