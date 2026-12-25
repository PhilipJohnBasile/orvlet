// Provider instances (specs/multi-ai-chat.md, "Instances").
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildExternalAgentCatalog,
  buildExternalAgentEnv,
  parseExternalAgentsConfig,
} from "../src/external-agents.ts";

const instance = (id: string, environment?: Record<string, string>, instanceOf = "claude-code") => ({
  id,
  title: id,
  instanceOf,
  ...(environment ? { environment } : {}),
});

test("two instances of an integration each get their own entry and account", () => {
  const { agents, skipped } = parseExternalAgentsConfig({
    version: 1,
    agents: [
      instance("claude-work", { CLAUDE_CONFIG_DIR: "~/.claude-work" }),
      instance("claude-home", { CLAUDE_CONFIG_DIR: "~/.claude-home" }),
    ],
  });
  assert.deepEqual(skipped, []);
  const catalog = buildExternalAgentCatalog(agents);
  const work = catalog.find((entry) => entry.id === "claude-work")!;
  assert.equal(work.integration, "claude-code");
  assert.deepEqual(work.candidates, catalog.find((entry) => entry.id === "claude-code")!.candidates);
  assert.notEqual(work.environment?.CLAUDE_CONFIG_DIR, catalog.find((entry) => entry.id === "claude-home")!.environment?.CLAUDE_CONFIG_DIR);
});

test("an instance that would share an account is skipped with its reason", () => {
  const { agents, skipped } = parseExternalAgentsConfig({
    version: 1,
    agents: [
      instance("no-account"),
      instance("first", { CLAUDE_CONFIG_DIR: "~/.same" }),
      instance("second", { CLAUDE_CONFIG_DIR: "~/.same" }),
      instance("orphan", { HOME: "/x" }, "missing-agent"),
    ],
  });
  assert.deepEqual(agents.map((agent) => agent.id), ["first"]);
  assert.equal(skipped.length, 3);
  assert.match(skipped[0]!.message, /must set CLAUDE_CONFIG_DIR/);
  assert.equal(skipped[0]!.index, 0);
  assert.match(skipped[1]!.message, /same account/);
  assert.match(skipped[2]!.message, /not on this computer/);
});

test("an integration with no account variable is separated by its home", () => {
  const { agents, skipped } = parseExternalAgentsConfig({
    version: 1,
    agents: [instance("goose-a", { HOME: "/homes/a" }, "goose"), instance("goose-b", undefined, "goose")],
  });
  assert.deepEqual(agents.map((agent) => agent.id), ["goose-a"]);
  assert.match(skipped[0]!.message, /HOME or XDG_CONFIG_HOME/);
});

test("credentials cannot be stored as instance values", () => {
  const { agents, skipped } = parseExternalAgentsConfig({
    version: 1,
    agents: [instance("leaky", { CLAUDE_CONFIG_DIR: "~/.x", ANTHROPIC_API_KEY: "value" })],
  });
  assert.equal(agents.length, 0);
  assert.match(skipped[0]!.message, /Credentials cannot be stored/);
});

test("an instance's environment drops ambient account values", () => {
  const { agents } = parseExternalAgentsConfig({
    version: 1,
    agents: [instance("claude-work", { CLAUDE_CONFIG_DIR: "~/.claude-work" })],
  });
  const entry = buildExternalAgentCatalog(agents).find((item) => item.id === "claude-work")!;
  const env = buildExternalAgentEnv(
    { HOME: "/home/u", PATH: "/bin", ANTHROPIC_API_KEY: "ambient", CLAUDE_CONFIG_DIR: "/default" },
    entry.env,
    entry.environment,
  );
  assert.equal(env.CLAUDE_CONFIG_DIR, "/home/u/.claude-work");
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
});

test("an entry without instanceOf still needs a command", () => {
  const { skipped } = parseExternalAgentsConfig({ version: 1, agents: [{ id: "plain", title: "Plain" }] });
  assert.equal(skipped.length, 1);
});
