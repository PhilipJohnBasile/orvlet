// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/muse-options.row3113.test.ts
// Muse Code's model catalog mapping (pure) and a real `muse serve --provider echo` session that
// forks itself and drops its memory on rollback (rows 3102/3113).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExternalAgentTurnHandlers } from "@orvlet/contracts";
import { museMspDriver } from "../src/external-agent/muse-msp-driver.ts";
import {
  MUSE_EFFORT_OPTION_ID,
  MUSE_MODEL_OPTION_ID,
  museEffortTiers,
  museOptionsFromCatalog,
} from "../src/external-agent/muse-options.ts";
import { NativeExternalAgent } from "../src/external-agent/native-agent.ts";

test("row 3113: the catalog becomes a model menu and the selected model's effort tiers", () => {
  const options = museOptionsFromCatalog(
    {
      providerId: "meta",
      models: [
        {
          modelId: "muse-large",
          displayLabel: "Muse Large",
          providerId: "meta",
          profileId: "work",
          description: "The big one",
          variants: ["low", "high"],
          reasoningEffortVariants: [{ tier: "low" }, { tier: "high", description: "More thinking" }],
          defaultReasoningEffort: "high",
          isDefault: true,
        },
        { modelId: "muse-small", displayLabel: "Muse Small", isActive: true },
      ],
    },
    { [MUSE_MODEL_OPTION_ID]: "muse-large" },
  );
  assert.equal(options.length, 2);
  assert.deepEqual(options[0]?.values.map((value) => value.id), ["muse-large", "muse-small"]);
  assert.equal(options[0]?.currentValue, "muse-large");
  assert.equal(options[1]?.id, MUSE_EFFORT_OPTION_ID);
  assert.deepEqual(options[1]?.values.map((value) => value.id), ["low", "high"]);
  assert.equal(options[1]?.currentValue, "high");
  assert.equal(options[1]?.values[1]?.description, "More thinking");
});

test("row 3113: the active row wins by default and an unknown effort set hides the tier menu", () => {
  const options = museOptionsFromCatalog({
    models: [{ modelId: "a", displayLabel: "A" }, { modelId: "b", displayLabel: "B", isActive: true, variants: { kind: "unknown" } }],
  });
  assert.equal(options[0]?.currentValue, "b");
  assert.equal(options.length, 1);
  assert.deepEqual(museEffortTiers({ modelId: "b", displayLabel: "B", variants: { kind: "unknown" } }), []);
});

const onPath = (command: string) => {
  try {
    return execFileSync("which", [command], { encoding: "utf8" }).trim() || undefined;
  } catch {
    return undefined;
  }
};

function recorder(): ExternalAgentTurnHandlers {
  return {
    onUpdate: () => undefined,
    onNotice: () => undefined,
    requestPermission: async () => "allow_once",
  };
}

test("row 3113: a real Muse session lists its options, forks natively and rolls back to a fresh session", { skip: onPath("muse") ? false : "muse is not installed" }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-muse-fork-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agent = new NativeExternalAgent({
    binding: { version: 1, agentId: "muse", title: "Muse Code", useWorktree: false },
    workspacePath: dir,
    driver: museMspDriver,
    resolveLaunch: async () => ({
      command: onPath("muse")!,
      args: ["serve", "--provider", "echo"],
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
      installHint: "Install Muse.",
    }),
    directoryExists: async () => true,
    clientVersion: "test",
  });
  t.after(() => agent.close());
  await agent.runTurn({ prompt: [{ type: "text", text: "first" }], cwd: dir, signal: new AbortController().signal, handlers: recorder() });
  const first = agent.binding().acpSessionId;
  assert.ok(first);
  assert.ok(agent.sessionOptions(), "the model/list answer reaches the session option surface");
  const fork = await agent.forkSession(dir);
  assert.equal(fork.native, true);
  assert.ok(fork.acpSessionId);
  assert.notEqual(fork.acpSessionId, first);
  assert.equal(agent.binding().acpSessionId, fork.acpSessionId);
  const rolled = await agent.rollbackSession();
  assert.equal(rolled.native, false);
  assert.equal(agent.binding().acpSessionId, undefined);
});
