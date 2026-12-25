// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-forked-subagent-safety.test.ts
// Forked subagents (specs/forked-subagents.md "Opt-in", "3." and "5."): who may fork, onto which
// model, which tools the child keeps, and when the seed still fits the window.
import assert from "node:assert/strict";
import test from "node:test";
import { forkerProfile, runFork, seeded, toolNames, type Body } from "./v4-fork-harness.ts";

test("a fork profile on another model gets no parent conversation and not the parent's key", { timeout: 120_000 }, async () => {
  const { harness, parentRequests, childRequests } = await runFork({
    profileExtra: "model: fixture/other-model\nthoughtLevel: default\n",
    extraModelIds: ["other-model"],
    apiExtra: { promptCacheKey: "prompt_cache_key" },
  });
  try {
    assert.equal(parentRequests[0]!.model, "fixture-model");
    assert.equal(childRequests[0]!.model, "other-model", "the child runs on the profile's model");
    assert.equal(seeded(childRequests[0]!), false, "no parent message went to the other model");
    assert.notEqual(childRequests[0]!.prompt_cache_key, parentRequests[0]!.prompt_cache_key, "not the parent's key");
    assert.match(JSON.stringify(childRequests[0]!.messages), /could not start from its parent's conversation/u);
  } finally {
    await harness.close();
  }
});

test("a project fork profile needs folder trust", { timeout: 180_000 }, async () => {
  for (const trust of [undefined, "untrusted"] as const) {
    const run = await runFork({ where: "project", ...(trust ? { trust } : {}) });
    try {
      assert.equal(seeded(run.childRequests[0]!), false, `a ${trust ?? "undecided"} folder's fork: true is ignored`);
    } finally {
      await run.harness.close();
    }
  }
  const trusted = await runFork({ where: "project", trust: "trusted" });
  try {
    assert.equal(seeded(trusted.childRequests[0]!), true, "a trusted folder's fork profile forks");
  } finally {
    await trusted.harness.close();
  }
});

test("a project profile never shadows a user profile of the same name", { timeout: 120_000 }, async () => {
  const { harness, childRequests } = await runFork({
    where: "project",
    trust: "trusted",
    userProfile: forkerProfile({ fork: false }, "USER-PROFILE-PROMPT"),
  });
  try {
    const first = JSON.stringify(childRequests[0]!.messages);
    assert.match(first, /USER-PROFILE-PROMPT/u, "the user's profile runs");
    assert.doesNotMatch(first, /You summarize\./u, "the project file is skipped");
    assert.equal(seeded(childRequests[0]!), false, "the project file's fork: true does not apply");
  } finally {
    await harness.close();
  }
});

test("a fork child keeps its own tools after the parent's", { timeout: 180_000 }, async () => {
  const forked = await runFork();
  const plain = await runFork({ fork: false });
  try {
    const parentNames = toolNames(forked.parentRequests[0]!);
    const forkNames = toolNames(forked.childRequests[0]!);
    const plainNames = toolNames(plain.childRequests[0]!);
    assert.deepEqual(forkNames.slice(0, parentNames.length), parentNames, "the parent's list comes first");
    const childOnly = plainNames.filter((name) => !parentNames.includes(name));
    assert.ok(childOnly.length > 0, `an ordinary child has tools the parent lacks: ${JSON.stringify(plainNames)}`);
    assert.deepEqual(
      plainNames.filter((name) => !forkNames.includes(name)),
      [],
      "no tool of the child's own is lost",
    );
    assert.deepEqual(forkNames.slice(parentNames.length), childOnly, "the child's extra tools follow, in its order");
  } finally {
    await forked.harness.close();
    await plain.harness.close();
  }
});

test("the seed still fits at about 55% of 64k, 96k and 128k windows with a full prompt profile", { timeout: 300_000 }, async () => {
  // Calibrate: the size of the parent's request without padding, as the server reports it.
  const base = await runFork({ reportPromptTokens: true });
  const baseChars = JSON.stringify(base.parentRequests[0]!).length;
  await base.harness.close();
  // 64k is 65,536: a known window below that cannot use Full (FULL_PROMPT_CONTEXT_WINDOW_MIN,
  // specs/provider-neutral-models.md "Prompt size"), so 64,000 would silently measure Compact.
  for (const window of [65_536, 96_000, 128_000]) {
    const targetChars = Math.floor(window * 0.55 * 4);
    assert.ok(targetChars > baseChars, `the ${window} window leaves room for the fixture request (${baseChars} characters)${targetChars > baseChars ? "" : `; numeric sizes: ${requestSizeDiagnostics(base.parentRequests[0]!)}`}`);
    const pad = "lorem ipsum dolor sit amet ".repeat(Math.ceil((targetChars - baseChars) / 27));
    const run = await runFork({ reportPromptTokens: true, contextWindow: window, parentPad: pad });
    try {
      const reported = Math.ceil(JSON.stringify(run.parentRequests[0] as Body).length / 4);
      assert.ok(reported > window * 0.5 && reported < window * 0.6, `the parent's request is ${reported} tokens of ${window}`);
      assert.ok((run.parentRequests[0]!.tools as unknown[]).length >= (base.parentRequests[0]!.tools as unknown[]).length, `the ${window} request keeps the full tool set`);
      assert.equal(seeded(run.childRequests[0]!), true, `the child is seeded at ${window}`);
    } finally {
      await run.harness.close();
    }
  }
});

function requestSizeDiagnostics(body: Body): string {
  const serializedChars = (value: unknown) => JSON.stringify(value)?.length ?? 0;
  const { messages, tools, ...envelope } = body;
  const entries = tools as Array<{ function: { name: string; description?: string; parameters?: unknown } }>;
  return JSON.stringify({
    totalSerializedChars: serializedChars(body),
    messagesSerializedChars: serializedChars(messages),
    toolsSerializedChars: serializedChars(tools),
    envelopeSerializedChars: serializedChars(envelope),
    messages: (messages as Array<{ role: string; content?: unknown }>).map((message, index) => ({
      index,
      role: message.role,
      contentSerializedChars: serializedChars(message.content),
      totalSerializedChars: serializedChars(message),
    })),
    tools: entries.map((tool, index) => ({
      index,
      name: tool.function.name,
      totalSerializedChars: serializedChars(tool),
      descriptionChars: tool.function.description?.length ?? 0,
      descriptionSerializedChars: serializedChars(tool.function.description),
      parametersSerializedChars: serializedChars(tool.function.parameters),
    })),
    largestDescriptionSections: entries.flatMap((tool, toolIndex) =>
      (tool.function.description ?? "").split(/\n{2,}/u).map((section, sectionIndex) => ({
        toolIndex,
        name: tool.function.name,
        sectionIndex,
        characterCount: section.length,
      })),
    ).sort((left, right) => right.characterCount - left.characterCount).slice(0, 24),
  });
}
