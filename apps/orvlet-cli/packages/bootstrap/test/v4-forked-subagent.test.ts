// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-forked-subagent.test.ts
// Forked subagents (specs/forked-subagents.md) through the real protocol agent (fake desktop Host)
// and a scripted OpenAI-compatible model on 127.0.0.1. A task that ran a private `!!` command starts
// a `fork: true` profile. The child's first request starts with the parent's last request; the
// child's stored transcript holds only its own conversation; no fork appears in the checkpoint
// tree; no request carries the private command.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { derivePromptCacheKey, llamaCppSlotForKey } from "../../adapters/src/model/prompt-cache-key.ts";
import { childSessionOf, leadingSystem, messages, runFork, text, toolNames } from "./v4-fork-harness.ts";

/** The llama.cpp slot a session's agent steps are assigned (its own derived key). */
const slotOf = (sessionId: string) => llamaCppSlotForKey(derivePromptCacheKey(sessionId, "agent_step")!);

test("a fork child's first request starts with the parent's conversation; the seed stays hidden", { timeout: 120_000 }, async () => {
  const { harness, sessionId, parentRequests, childRequests } = await runFork();
  try {
    const parent = messages(parentRequests[0]!);
    const child = messages(childRequests[0]!);
    const parentHistory = parent.slice(leadingSystem(parent));
    const childAfterSystem = child.slice(leadingSystem(child));
    assert.ok(parentHistory.length > 0);
    assert.deepEqual(childAfterSystem.slice(0, parentHistory.length), parentHistory, "the child continues the parent's conversation");

    // The system prompt is the parent's, byte for byte; the child's own instructions follow the
    // parent's conversation as one user message, then its task.
    assert.ok(leadingSystem(parent) > 0);
    assert.equal(
      JSON.stringify(child.slice(0, leadingSystem(child))),
      JSON.stringify(parent.slice(0, leadingSystem(parent))),
      "byte-identical system messages",
    );
    const instructions = childAfterSystem[parentHistory.length]!;
    assert.equal(instructions.role, "user");
    assert.match(text(instructions), /^You are now a forked subagent[\s\S]*You summarize\./u);
    assert.match(JSON.stringify(childAfterSystem.slice(parentHistory.length + 1)), /Summarize what we did/u);

    // Hidden: the child's stored transcript has only its own conversation. Reviving the ended child
    // (SendMessage) resumes it from that transcript, and its request carries no seed.
    const childSession = await childSessionOf(harness, sessionId);
    const before = childRequests.length;
    const revive = await harness.host.command("messageSubagent", sessionId, { childSessionId: childSession, message: "[[CHILD]] REVIVE" });
    assert.equal(revive.status, "accepted", JSON.stringify(revive));
    await harness.host.waitFor(() => childRequests.length > before, 30_000, "the revived child's request");
    const revived = JSON.stringify(childRequests[before]!.messages);
    assert.match(revived, /Summarize what we did/u, "the revived child keeps its own task");
    assert.doesNotMatch(revived, /\[\[PARENT\]\]/u, "the seed is not in the child's stored transcript");
    const tree = await harness.host.call("v4/conversation/checkpoints", { sessionId });
    const items = (tree.result as { items: Array<{ kind: string }> }).items;
    assert.equal(items.filter((item) => item.kind === "fork").length, 0, "no fork in the checkpoint tree");

    // The private command ran and is in the parent's transcript, but reached no model, parent or child.
    const parentStored = await harness.host.call("session/messages", { sessionId });
    assert.match(JSON.stringify(parentStored.result), /PRIVMARKER/u, "the private row exists");
    for (const body of [...parentRequests, ...childRequests]) assert.doesNotMatch(JSON.stringify(body.messages), /PRIVMARKER|printf PRIV/u);
  } finally {
    await harness.close();
  }
});

test("a fork child lists the parent's exact tools, but its Agent call is refused and starts nothing", { timeout: 120_000 }, async () => {
  const { harness, sessionId, parentRequests, childRequests } = await runFork({ childCallsAgent: true });
  try {
    const parentTools = parentRequests[0]!.tools as Array<{ function?: { name?: string } }>;
    const names = parentTools.map((tool) => tool.function?.name);
    assert.ok(names.includes("Agent"), "the parent was offered Agent");
    const childTools = childRequests[0]!.tools as unknown[];
    assert.equal(JSON.stringify(childTools.slice(0, parentTools.length)), JSON.stringify(parentTools), "the parent's tool definitions first, byte for byte");
    assert.match(JSON.stringify(childRequests[0]!.messages), /not available to you:[^"]*Agent/u, "the child is told which listed tools it cannot use");

    // The child named Agent: the gate refused it, and its next request carries the refusal.
    assert.ok(childRequests.length >= 2, "the child continued after the refusal");
    const afterRefusal = JSON.stringify(childRequests[1]!.messages);
    assert.match(afterRefusal, /"role":"tool"[^}]*"content":"(Tool not found: Agent|Tool Agent is not available in this session)/u);
    const subagents = await harness.host.call("session/subagents", { sessionId, endedLimit: 20 });
    const result = subagents.result as { running: unknown[]; ended: { items: unknown[] } };
    assert.equal(result.running.length + result.ended.items.length, 1, "only the fork child ever ran");
  } finally {
    await harness.close();
  }
});

test("a listed tool outside a fork child's own profile allowlist is refused and does not run", { timeout: 120_000 }, async () => {
  const { harness, parentRequests, childRequests } = await runFork({ childCallsWrite: true, profileExtra: "tools: Read, Grep\n" });
  try {
    const parentTools = parentRequests[0]!.tools as unknown[];
    assert.ok(toolNames(parentRequests[0]!).includes("Write"));
    assert.equal(JSON.stringify((childRequests[0]!.tools as unknown[]).slice(0, parentTools.length)), JSON.stringify(parentTools), "the parent's list, Write included");
    const afterRefusal = JSON.stringify(childRequests[1]!.messages);
    assert.match(afterRefusal, /"role":"tool"[^}]*"content":"(Tool not found: Write|Tool Write is not available in this session)/u);
    assert.equal(existsSync(join(harness.home.workspace, "fork-wrote.txt")), false, "nothing was written");
  } finally {
    await harness.close();
  }
});

test("prompt_cache_key: the child's first request carries the parent's key and starts with the parent's whole request", { timeout: 120_000 }, async () => {
  const { harness, parentRequests, childRequests } = await runFork({ apiExtra: { promptCacheKey: "prompt_cache_key" } });
  try {
    const parent = parentRequests[0]!;
    const child = childRequests[0]!;
    assert.match(String(parent.prompt_cache_key), /^orvlet-[0-9a-f]{32}$/u);
    assert.equal(child.prompt_cache_key, parent.prompt_cache_key, "the same key as the parent's last request");
    const parentMessages = messages(parent);
    assert.equal(
      JSON.stringify(messages(child).slice(0, parentMessages.length)),
      JSON.stringify(parentMessages),
      "the same prefix: every message of the parent's last request, byte for byte",
    );
    const parentTools = parent.tools as unknown[];
    assert.equal(JSON.stringify((child.tools as unknown[]).slice(0, parentTools.length)), JSON.stringify(parentTools));
  } finally {
    await harness.close();
  }
});

test("llama.cpp slots: a fork child is assigned the slot of its own key, not the parent's", { timeout: 120_000 }, async () => {
  const { harness, sessionId, parentRequests, childRequests } = await runFork({ apiExtra: { promptCacheKey: "llama-cpp-slot" } });
  try {
    const childSession = await childSessionOf(harness, sessionId);
    assert.equal(parentRequests[0]!.id_slot, slotOf(sessionId), "the parent's slot is its own key's");
    assert.equal(childRequests[0]!.id_slot, slotOf(childSession), "the child's slot is its own key's");
    assert.notEqual(slotOf(childSession), slotOf(sessionId));
    assert.equal(JSON.stringify(messages(childRequests[0]!).slice(0, messages(parentRequests[0]!).length)), JSON.stringify(messages(parentRequests[0]!)));
  } finally {
    await harness.close();
  }
});

test("a profile without fork: true is unchanged: the child starts from its own task only", { timeout: 120_000 }, async () => {
  const { harness, sessionId, parentRequests, childRequests } = await runFork({ fork: false, apiExtra: { promptCacheKey: "llama-cpp-slot" } });
  try {
    const first = JSON.stringify(childRequests[0]!.messages);
    assert.match(first, /Summarize what we did/u);
    assert.doesNotMatch(first, /\[\[PARENT\]\]/u, "no parent conversation without the opt-in");
    // Regression: a subagent that inherits its parent's model used to send the parent's slot.
    const childSession = await childSessionOf(harness, sessionId);
    assert.equal(parentRequests[0]!.id_slot, slotOf(sessionId));
    assert.equal(childRequests[0]!.id_slot, slotOf(childSession), "an ordinary subagent is assigned its own key's slot");
  } finally {
    await harness.close();
  }
});
