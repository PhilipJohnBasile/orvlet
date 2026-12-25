// Row 1521 (specs/campaign-workbench.md): campaign_report and campaign_change_file through the real
// protocol agent (stdio protocol, real tool executor and permission flow) in Full access mode. The
// report runs without a prompt; each change file asks with only Allow once and Deny even in Full
// access; a denied call writes nothing; Allow once writes exactly the reviewed file. No socket
// outside loopback is attempted.
// Run: pnpm exec tsx --test tests/campaign-workbench-agent-row1521.test.ts
import assert from "node:assert/strict";
import { cp, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runScriptedAgent, type ScriptedStep } from "./fixtures/rescope-protocol-agent.ts";

const FIXTURES = new URL("./fixtures/campaign-workbench/", import.meta.url);
const CHANGES = {
  file_paths: ["exports/google-ads-oct.csv"],
  account_label: "Acme Shoes (123-456-7890)",
  changes: [
    { action: "set_budget", campaign: "Brand Search", budget: 65, currency: "USD", reason: "ROAS 8.11 on lines 4-6" },
    { action: "pause", campaign: "Display Remarketing", reason: "90 USD and 0 conversions on line 9" },
  ],
};

const steps: ScriptedStep[] = [
  { label: "measure the exports", call: { name: "campaign_report", arguments: { file_paths: ["exports/google-ads-oct.csv", "exports/meta-ads-oct.csv"] } } },
  { label: "first change file (user denies)", answer: "deny", call: { name: "campaign_change_file", arguments: { ...CHANGES, output_path: "changes/denied.csv" } } },
  { label: "second change file (user allows once)", answer: "allow", call: { name: "campaign_change_file", arguments: { ...CHANGES, output_path: "changes/reviewed.csv" } } },
];

test("row 1521: the change file asks every time in Full access; a denial writes nothing", { timeout: 150_000 }, async () => {
  let workspace = "";
  let csv = "";
  let deniedExists = true;
  const run = await runScriptedAgent({
    steps,
    mode: "yolo",
    userText: "Measure my exported campaigns and prepare the budget change file.",
    onHome: (home) => (workspace = home.workspace),
    prepareHome: async (home) => {
      await cp(FIXTURES, join(home.workspace, "exports"), { recursive: true });
    },
    beforeClose: async () => {
      deniedExists = await stat(join(workspace, "changes/denied.csv")).then(() => true, () => false);
      csv = await readFile(join(workspace, "changes/reviewed.csv"), "utf8");
    },
  });
  assert.ok(run.offeredTools.includes("campaign_report") && run.offeredTools.includes("campaign_change_file"), run.offeredTools.join(", "));
  assert.deepEqual(run.prompts.map((prompt) => prompt.label), ["first change file (user denies)", "second change file (user allows once)"], "the report never asks; each change file does");
  for (const prompt of run.prompts) {
    assert.equal(prompt.options.some((option) => /always|session|project/iu.test(option)), false, `only Allow once and Deny: ${prompt.options.join(", ")}`);
    assert.match(prompt.payload, /Acme Shoes \(123-456-7890\)/u, "the prompt names the account");
    assert.match(prompt.payload, /65/u, "the prompt carries the exact amount");
  }
  const [report, denied, allowed] = run.toolResults;
  assert.match(report!, /Brand Search: impressions 3100, clicks 224/u);
  assert.match(report!, /rows: exports\/google-ads-oct\.csv lines 4, 5, 6/u);
  assert.match(report!, /Fall Sale: impressions 36000, clicks 480/u);
  assert.match(denied!, /denied|rejected|not allowed/iu);
  assert.equal(deniedExists, false, "the denied call wrote nothing");
  assert.match(allowed!, /Wrote the reviewed change file changes\/reviewed\.csv \(2 change rows/u);
  assert.match(csv, /^Account,Action,Campaign,/u);
  assert.match(csv, /Acme Shoes \(123-456-7890\),Set budget,Brand Search,,,,65,USD,50,/u);
  assert.match(csv, /Pause,Display Remarketing,,Paused,/u);
  assert.deepEqual(run.externalAttempts, [], "nothing left this Mac");
  console.log(JSON.stringify({ prompts: run.prompts.map(({ label, options }) => ({ label, options })), externalAttempts: run.externalAttempts }, null, 2));
});
