// Run with: pnpm exec tsx --test tests/fork-seed.test.ts
// specs/forked-subagents.md: which seed a fork child gets, how big it counts, and what the runtime
// layer of a model-inheriting child keeps.
import assert from "node:assert/strict";
import test from "node:test";
import type { ModelInputMessage, ModelToolContract } from "../apps/orvlet-cli/packages/contracts/src/model/index.ts";
import {
  FORK_WITHOUT_PARENT_NOTE,
  forkSeedTokens,
  forkedRequestTokens,
  type ForkStepSnapshot,
} from "../apps/orvlet-cli/packages/core/src/runtime/fork-prefix.ts";
import { forkSeedInputTokens, resolveForkSeed } from "../apps/orvlet-cli/packages/core/src/runtime/methods/fork-seed.ts";
import { withoutCallerScopedFields } from "../apps/orvlet-cli/packages/core/src/runtime/methods/runtime-model.ts";
import { projectMessagesForInputFormat } from "../apps/orvlet-cli/packages/core/src/runtime/helpers/media-capability.ts";
import { estimateMessageTokens } from "../apps/orvlet-cli/packages/core/src/compact/manual.ts";
import { estimateToolSchemaTokens } from "../apps/orvlet-cli/packages/core/src/tool/deferred-tools.ts";

const tool = (name: string): ModelToolContract =>
  ({ name, description: `${name} tool`, inputSchema: { type: "object" } }) as ModelToolContract;
const snapshot = (over: Partial<ForkStepSnapshot> = {}): ForkStepSnapshot => ({
  messages: [
    { role: "system", content: "Parent system" },
    { role: "user", content: "Parent question ".repeat(50) },
  ] as ModelInputMessage[],
  tools: [tool("Read"), tool("Agent")],
  providerId: "fixture",
  modelId: "fixture-model",
  toolCallIds: new Set(["call_1"]),
  ...over,
});
const runtime = (over: Record<string, unknown> = {}) =>
  ({ config: {}, forkStepSnapshot: snapshot(), sessionId: "sess_parent", promptCacheGeneration: undefined, ...over }) as never;
const forkProfile = { fork: true, source: "user" as const, name: "forker" };
const same = { providerId: "fixture", modelId: "fixture-model" };

test("resolveForkSeed: the snapshot of the call's own request, on the parent's model only", () => {
  const seeded = resolveForkSeed(runtime(), { profile: forkProfile, parentToolCallId: "call_1", childSelection: same });
  assert.equal(seeded.forkPrefix?.promptCacheScope, "sess_parent");
  assert.equal(seeded.note, undefined);

  const otherModel = resolveForkSeed(runtime(), { profile: forkProfile, parentToolCallId: "call_1", childSelection: { ...same, modelId: "other-model" } });
  assert.deepEqual(otherModel, { note: FORK_WITHOUT_PARENT_NOTE }, "another model: no seed");
  const otherProvider = resolveForkSeed(runtime(), { profile: forkProfile, parentToolCallId: "call_1", childSelection: { ...same, providerId: "cloud" } });
  assert.deepEqual(otherProvider, { note: FORK_WITHOUT_PARENT_NOTE }, "another provider: no seed");

  const otherCall = resolveForkSeed(runtime(), { profile: forkProfile, parentToolCallId: "call_9", childSelection: same });
  assert.deepEqual(otherCall, { note: FORK_WITHOUT_PARENT_NOTE }, "a call another request made: no seed");
  const afterTurn = resolveForkSeed(runtime({ forkStepSnapshot: undefined }), { profile: forkProfile, parentToolCallId: "call_1", childSelection: same });
  assert.deepEqual(afterTurn, { note: FORK_WITHOUT_PARENT_NOTE }, "a cleared snapshot (turn ended): no seed");

  assert.deepEqual(resolveForkSeed(runtime(), { profile: { ...forkProfile, fork: false }, parentToolCallId: "call_1", childSelection: same }), {});
  assert.deepEqual(resolveForkSeed(runtime(), { profile: forkProfile, resumeFromStore: true, parentToolCallId: "call_1", childSelection: same }), {});
});

test("resolveForkSeed: a project fork profile needs the folder's trust", () => {
  const project = { ...forkProfile, source: "project" as const };
  assert.deepEqual(resolveForkSeed(runtime(), { profile: project, parentToolCallId: "call_1", childSelection: same }), {});
  const trusted = resolveForkSeed(runtime({ config: { forkProjectProfilesAllowed: true } }), {
    profile: project,
    parentToolCallId: "call_1",
    childSelection: same,
  });
  assert.ok(trusted.forkPrefix);
});

test("the seed's size: the parent's reported input tokens, else the runtime's estimators", () => {
  const estimated = snapshot();
  const expected =
    estimateMessageTokens(estimated.messages) + estimated.tools!.reduce((sum, entry) => sum + estimateToolSchemaTokens(entry), 0);
  assert.equal(forkSeedTokens(estimated), expected);
  assert.equal(forkSeedTokens(snapshot({ reportedInputTokens: 12_345 })), 12_345);

  const childMessages = [{ role: "user", content: "Child task" }] as ModelInputMessage[];
  const extra = tool("RespondToCoordinator");
  assert.equal(
    forkedRequestTokens({ snapshot: snapshot({ reportedInputTokens: 1_000 }), childMessages, childTools: [tool("Read"), extra] }),
    1_000 + estimateMessageTokens(childMessages) + estimateToolSchemaTokens(extra),
    "the seed, the child's own messages and only its extra tools",
  );
  assert.equal(
    forkedRequestTokens({ snapshot: snapshot({ reportedInputTokens: 1_000 }), childMessages, childProviderUsageTokens: 4_321 }),
    4_321,
    "the child's own usage once it has one",
  );
});

test("the first-step output limit counts the seed until the child has usage", () => {
  const prefix = { snapshot: snapshot({ reportedInputTokens: 9_000 }), promptCacheScope: "sess_parent" };
  const messages = [{ role: "user", content: "Child task" }] as ModelInputMessage[];
  assert.equal(forkSeedInputTokens({ config: { forkPrefix: prefix } } as never, messages, []), 9_000);
  assert.equal(forkSeedInputTokens({ config: { forkPrefix: prefix }, forkPrefixDropped: true } as never, messages, []), 0);
  assert.equal(forkSeedInputTokens({ config: {} } as never, messages, []), 0);
});

test("a seed with images is sent as text notes to a model that takes no images", () => {
  const seed = [
    {
      role: "user",
      content: [
        { type: "text", text: "Look" },
        { type: "image", mediaType: "image/png", dataUrl: "data:image/png;base64,AAAA", source: { id: "a", kind: "inline", mimeType: "image/png", placeholder: "photo.png" } },
      ],
    },
  ] as unknown as ModelInputMessage[];
  const projected = projectMessagesForInputFormat(seed, { supportsImage: false, supportsPdf: false, supportsVideo: false } as never);
  assert.doesNotMatch(JSON.stringify(projected.messages), /"type":"image"/u);
  assert.equal(projected.omittedImageCount, 1);
});

test("a model-inheriting child's layer keeps the caller's cache scopes and never adds token confidence", () => {
  const parentLayer = { promptCacheScope: "sess_parent", promptCacheFamilyScope: "fam", requestTokenConfidence: true, modelRetryBudget: "x" } as never;
  assert.deepEqual(withoutCallerScopedFields(parentLayer), { modelRetryBudget: "x" });
});
