// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/mcp-wizard-row2672.test.ts
// Row 2672 (specs/headless-cli.md, "MCP setup wizard"): the /mcp add wizard state machine and its write
// through the existing `orvlet mcp add` code path in an isolated home.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { handleMcpCommand } from "../src/command-center/handlers/mcp.js";
import { advanceWizard, startWizard, splitCommandLine, type WizardOutcome } from "../src/mcp-config/wizard.js";

const trusted = { projectTrusted: true };
function step(outcome: WizardOutcome, answer: string, ctx = trusted): WizardOutcome {
  assert.equal(outcome.kind, "prompt");
  return advanceWizard((outcome as Extract<WizardOutcome, { kind: "prompt" }>).state, answer, ctx);
}

test("validation errors keep the step and explain", () => {
  let o = startWizard();
  o = step(o, "bad name!");
  assert.equal(o.kind === "prompt" && o.state.step, "name");
  assert.match(o.kind === "prompt" ? (o.error ?? "") : "", /letters/u);
  o = step(o, "docs");
  o = step(o, "ftp");
  assert.equal(o.kind === "prompt" && o.state.step, "transport");
  o = step(o, "http");
  o = step(o, "file:///x");
  assert.equal(o.kind === "prompt" && o.state.step, "url");
  o = step(o, "https://example.test/mcp");
  o = step(o, "project", { projectTrusted: false });
  assert.match(o.kind === "prompt" ? (o.error ?? "") : "", /not trusted/u);
});

test("cancel works at any step", () => {
  assert.equal(step(startWizard(), "cancel").kind, "cancelled");
  let o = step(startWizard(), "docs");
  o = step(o, "stdio");
  assert.equal(step(o, "Cancel").kind, "cancelled");
});

test("secret steps are flagged and the review hides values", () => {
  let o = startWizard();
  for (const a of ["docs", "http", "https://example.test/mcp", "user"]) o = step(o, a);
  assert.equal(o.kind === "prompt" && o.prompt.secret, true);
  o = step(o, "Authorization: Bearer TOPSECRET");
  o = step(o, "done");
  assert.equal(o.kind === "prompt" && o.state.step, "review");
  const help = o.kind === "prompt" ? o.prompt.help : "";
  assert.match(help, /Authorization = \*\*\*\*/u);
  assert.doesNotMatch(help, /TOPSECRET/u);
  const done = step(o, "yes");
  assert.equal(done.kind, "done");
});

test("splitCommandLine honours quotes", () => {
  assert.deepEqual(splitCommandLine(`npx -y "a b" 'c d'`), ["npx", "-y", "a b", "c d"]);
});

test("the wizard writes through mcp add into the user config and masks nothing it stores wrongly", async () => {
  const home = await mkdtemp(join(tmpdir(), "mcp-wizard-"));
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    const deps = { getApp: async () => ({}), getMode: () => undefined, workspaceDirectory: () => home } as never;
    const answers: Array<[string, string]> = [
      ["wizard", "docs"], ["wizard", "stdio"], ["wizard", "npx -y @scope/server"], ["wizard", "user"],
      ["wizard-secret", "API_KEY=sekret123"], ["wizard-secret", "done"],
    ];
    let result = await handleMcpCommand("add", deps);
    assert.equal(result.selection?.items[0]?.command, "/mcp wizard");
    for (const [kind, value] of answers) {
      result = await handleMcpCommand(`${kind} ${value}`, deps);
      assert.doesNotMatch(String(result.response), /sekret123/u);
    }
    assert.match(String(result.response), /API_KEY = \*\*\*\*/u);
    assert.equal(result.selection?.items[0]?.input?.cancelStatus?.includes("cancelled"), true);
    result = await handleMcpCommand("wizard yes", deps);
    assert.equal(result.exitCode, 0);
    assert.match(String(result.response), /Added/u);
    const text = await readFile(join(home, ".orvlet", "config.json"), "utf8").catch(() => "");
    const file = text || (await findConfig(home));
    assert.match(file, /"docs"/u);
    assert.match(file, /npx/u);
    assert.doesNotMatch(String(result.response), /sekret123/u);
    // a second add of the same name refuses through the existing path
    await handleMcpCommand("add", deps);
    for (const [kind, value] of [["wizard", "docs"], ["wizard", "stdio"], ["wizard", "x"], ["wizard", "user"], ["wizard-secret", "done"]] as const) {
      await handleMcpCommand(`${kind} ${value}`, deps);
    }
    result = await handleMcpCommand("wizard yes", deps);
    assert.equal(result.exitCode, 1);
    assert.match(String(result.response), /already exists/u);
  } finally {
    process.env.HOME = previous.HOME;
    process.env.USERPROFILE = previous.USERPROFILE;
    await rm(home, { recursive: true, force: true });
  }
});

async function findConfig(home: string): Promise<string> {
  const { mcpConfigLocation } = await import("../src/mcp-config/config-files.js");
  return readFile(mcpConfigLocation("user", home, home).orvletFile, "utf8");
}
