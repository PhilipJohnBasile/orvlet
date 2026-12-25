// specs/herd.md (row 2498): the coding-agent toolbar recognises agents from the command being run.
import assert from "node:assert/strict";
import test from "node:test";
import {
  TERMINAL_AGENT_BRANDS,
  terminalAgentBrand,
  terminalAgentFromCommand,
  terminalCommandProgram,
} from "../src/terminal/terminalAgentCatalog.js";

test("every agent in the catalog has a unique id, label, colour and command", () => {
  const ids = new Set<string>();
  const commands = new Set<string>();
  for (const brand of TERMINAL_AGENT_BRANDS) {
    assert.ok(brand.label.trim(), brand.id);
    assert.match(brand.color, /^#[0-9a-f]{6}$/iu);
    assert.ok(!ids.has(brand.id), `duplicate agent id ${brand.id}`);
    ids.add(brand.id);
    for (const command of brand.commands) {
      assert.ok(!commands.has(command), `duplicate command ${command}`);
      commands.add(command);
    }
  }
  for (const id of ["kiro", "muse", "antigravity", "claude", "codex", "gemini", "cursor", "copilot"]) {
    assert.ok(ids.has(id), `missing ${id}`);
  }
});

test("a command line names the agent it starts, including npx packages, paths and launchers", () => {
  assert.equal(terminalAgentFromCommand("kiro-cli chat"), "kiro");
  assert.equal(terminalAgentFromCommand("  muse --model x"), "muse");
  assert.equal(terminalAgentFromCommand("agy chat"), "antigravity");
  assert.equal(terminalAgentFromCommand("env FOO=1 /opt/homebrew/bin/claude"), "claude");
  assert.equal(terminalAgentFromCommand("npx @anthropic-ai/claude-code --resume abc"), "claude");
  assert.equal(terminalAgentFromCommand("npx -y claude-code@latest"), "claude");
  assert.equal(terminalAgentFromCommand("sudo -u me codex exec"), "codex");
  assert.equal(terminalAgentFromCommand("pnpm exec gemini"), "gemini");
  assert.equal(terminalAgentFromCommand("echo claude"), null);
  assert.equal(terminalAgentFromCommand("ls -la"), null);
  assert.equal(terminalAgentFromCommand(""), null);
});

test("the first program word skips assignments and launchers", () => {
  assert.equal(terminalCommandProgram("A=1 B=2 npx muse code"), "muse");
  assert.equal(terminalCommandProgram("FOO=bar"), null);
  assert.equal(terminalCommandProgram("git status"), "git");
});

test("an unknown agent keeps the status text alone", () => {
  assert.equal(terminalAgentBrand("some-new-agent"), null);
  assert.equal(terminalAgentBrand(""), null);
  assert.equal(terminalAgentBrand("muse-bin-123")?.id, "muse");
});
