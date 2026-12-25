// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/prompt-cache-reset.test.ts
// `/reset-cache` (specs/provider-neutral-models.md): the scope per cache generation, the key it
// derives, the parser, and restoring the generation from the session entry on resume.
import assert from "node:assert/strict";
import { test } from "node:test";
import { derivePromptCacheKey } from "../../adapters/src/model/prompt-cache-key.ts";
import { isResetCacheCommand } from "../src/runtime/helpers/commands.ts";
import { promptCacheScopeFor } from "../src/runtime/methods/prompt-cache-scope.ts";
import {
  SESSION_ENTRY_PROMPT_CACHE_GENERATION,
  restorePromptCacheGeneration,
} from "../src/runtime/methods/prompt-cache-reset.ts";

test("generation 0 keeps the session's key; each later generation has its own", () => {
  assert.equal(promptCacheScopeFor("sess_1", undefined), "sess_1");
  assert.equal(promptCacheScopeFor("sess_1", 0), "sess_1");
  assert.equal(promptCacheScopeFor("sess_1", 2), "sess_1#2");
  const original = derivePromptCacheKey(promptCacheScopeFor("sess_1", 0), "agent_step");
  const fresh = derivePromptCacheKey(promptCacheScopeFor("sess_1", 1), "agent_step");
  assert.notEqual(original, fresh);
  assert.equal(original, derivePromptCacheKey("sess_1", "agent_step"), "existing tasks keep their key");
  assert.doesNotMatch(String(fresh), /sess_1/u, "the session id is never sent");
});

test("the command is exactly /reset-cache", () => {
  assert.equal(isResetCacheCommand("/reset-cache"), true);
  assert.equal(isResetCacheCommand("  /reset-cache  "), true);
  assert.equal(isResetCacheCommand("/reset-cache now"), false);
  assert.equal(isResetCacheCommand("please /reset-cache"), false);
});

test("resume restores the latest stored generation and ignores damaged entries", async () => {
  const entries: Array<{ data: unknown }> = [{ data: { generation: 1 } }, { data: { generation: 3 } }];
  const runtime: { sessionId: never; sessionStore: unknown; logger: undefined; promptCacheGeneration?: number } = {
    sessionId: "sess_1" as never,
    logger: undefined,
    sessionStore: {
      sessionEntries: async (input: { type: string }) => {
        assert.equal(input.type, SESSION_ENTRY_PROMPT_CACHE_GENERATION);
        return entries;
      },
    },
  };
  await restorePromptCacheGeneration(runtime as never);
  assert.equal(runtime.promptCacheGeneration, 3);
  entries.push({ data: { generation: "x" } });
  runtime.promptCacheGeneration = undefined;
  await restorePromptCacheGeneration(runtime as never);
  assert.equal(runtime.promptCacheGeneration, undefined);
});
