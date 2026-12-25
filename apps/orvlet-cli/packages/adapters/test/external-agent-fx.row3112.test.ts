// Row 3112: fx over the generic ACP adapter (specs/external-agents.md, "fx (row 3112)").
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/external-agent-fx.row3112.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ExternalAgentPermissionAnswer, ExternalAgentTurnHandlers, ExternalAgentUpdate } from "@orvlet/contracts";
import { AcpExternalAgent } from "../src/external-agent/acp-external-agent.ts";
import { ExternalAgentError } from "../src/external-agent/errors.ts";

const FAKE_FX = fileURLToPath(new URL("./fixtures/fake-fx-acp.mjs", import.meta.url));

function recorder(answer: ExternalAgentPermissionAnswer = "allow_once") {
  const updates: ExternalAgentUpdate[] = [];
  const permissions: string[] = [];
  const handlers: ExternalAgentTurnHandlers = {
    onUpdate: (update) => updates.push(update),
    onNotice: () => undefined,
    requestPermission: async (request) => {
      permissions.push(request.toolCall.title);
      return answer;
    },
  };
  return { updates, permissions, handlers };
}

async function makeFx(t: test.TestContext, env: Record<string, string> = { AI_GATEWAY_API_KEY: "decoy" }) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-fx-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agent = new AcpExternalAgent({
    binding: { version: 1, agentId: "fx", title: "fx", useWorktree: false },
    workspacePath: dir,
    resolveLaunch: async () => ({
      command: process.execPath,
      args: [FAKE_FX],
      env: { PATH: process.env.PATH ?? "", HOME: dir, ...env },
      installHint: "curl -fsSL https://fx.sh/setup.sh | bash",
    }),
    directoryExists: async () => true,
    clientVersion: "test",
  });
  t.after(() => agent.close());
  return { agent, dir };
}

test("fx catalog entry resolves to `fx acp` with its login hint", async () => {
  const { BUILT_IN_EXTERNAL_AGENTS } = await import("@orvlet/shared/external-agents");
  const fx = BUILT_IN_EXTERNAL_AGENTS.find((entry) => entry.id === "fx");
  assert.ok(fx);
  assert.deepEqual(fx.candidates, [{ command: "fx", args: ["acp"] }]);
  assert.match(fx.loginHint ?? "", /fx login/u);
});

test("fx-shaped peer: models, Effort and Session Mode become controls; $ skills and a child view arrive", async (t) => {
  const { agent, dir } = await makeFx(t);
  const run = recorder("allow_once");
  const first = await agent.runTurn({ prompt: [{ type: "text", text: "hello" }], cwd: dir, signal: new AbortController().signal, handlers: run.handlers });
  assert.equal(first.stopReason, "end_turn");

  const options = agent.sessionOptions!()!;
  assert.deepEqual(
    options.options.map((option) => [option.id, option.category, option.currentValue]),
    [
      ["provider", "model", "gateway"],
      ["model", "model", "anthropic/claude-sonnet-5"],
      ["mode", "mode", "ask"],
      ["effort", "thought_level", "auto"],
    ],
  );
  assert.deepEqual(options.options.find((o) => o.id === "effort")?.values.map((v) => v.id), ["auto", "low", "medium", "high", "xhigh"]);
  assert.deepEqual(options.options.find((o) => o.id === "mode")?.values.map((v) => v.id), ["auto", "ask", "full-access"]);
  // $ skills come from the agent's available_commands_update (row 3096).
  assert.deepEqual(options.commands.map((c) => c.name), ["review", "$deploy"]);
  // Supervised (`ask`) mode: the edit was answered only through Orvlet's approval handler.
  assert.deepEqual(run.permissions, ["Edit greet.txt"]);
  // The delegated sub-agent is a read-only child record on the parent timeline (row 3103).
  const child = run.updates.filter((u) => u.type === "child").map((u) => u.child).filter((c) => c.id === "fx-child-1").at(-1);
  assert.ok(child);
  assert.equal(child.role, "Explorer");
  assert.equal(child.prompt, "Find where the greeting is built.");
  assert.equal(child.status, "completed");
  assert.equal(child.result, "The greeting is built in src/greet.ts.");

  // Effort and mode choices reach fx and are saved with the binding.
  await agent.setSessionOption!("effort", "high");
  await agent.setSessionOption!("mode", "auto");
  assert.deepEqual(agent.binding().selectedOptions, { effort: "high", mode: "auto" });

  // Auto mode: fx does not ask, and Orvlet does not invent an approval.
  const second = recorder("allow_once");
  await agent.runTurn({ prompt: [{ type: "text", text: "again" }], cwd: dir, signal: new AbortController().signal, handlers: second.handlers });
  assert.deepEqual(second.permissions, []);
  const text = second.updates.filter((u) => u.type === "text").map((u) => u.text).join("");
  assert.match(text, /mode=auto verdict=not-asked .* effort=high/u);
});

test("fx in ask mode with a denied approval does not run the edit", async (t) => {
  const { agent, dir } = await makeFx(t);
  const run = recorder("reject");
  await agent.runTurn({ prompt: [{ type: "text", text: "hello" }], cwd: dir, signal: new AbortController().signal, handlers: run.handlers });
  const edit = run.updates.filter((u) => u.type === "tool_call").map((u) => u.toolCall).filter((call) => call.id.endsWith("fx-edit-1")).at(-1);
  assert.equal(edit?.status, "failed");
  const text = run.updates.filter((u) => u.type === "text").map((u) => u.text).join("");
  assert.match(text, /verdict=no/u);
});

test("fx without sign-in is reported as needing `fx login`; Orvlet never signs in", async (t) => {
  const { agent, dir } = await makeFx(t, {});
  await assert.rejects(
    agent.runTurn({ prompt: [{ type: "text", text: "hello" }], cwd: dir, signal: new AbortController().signal, handlers: recorder().handlers }),
    (error: unknown) => error instanceof ExternalAgentError && error.code === "auth_required" && /fx login|sign in/iu.test(error.message),
  );
});
