// Run with: pnpm exec tsx --test packages/shared/test/git-agent-policy.test.ts
// Git rules for agent commands (specs/git-agent-policy.md; ledger rows 1865 and 1812): settings schema
// tolerance, resolution into the runtime preference, and the protocol schema that carries it.
import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_AGENT_COMMIT_TRAILER,
  DEFAULT_GIT_AGENT_POLICY,
  formatAgentCommitTrailer,
  gitAgentPolicySchema,
  resolveGitAgentPolicy,
} from "../src/git-agent-policy.ts";
import { gitWorkflowSettingsSchema, validateAgentCommitCoAuthorLabel } from "../src/git-workflow-settings.ts";
import { orvletSessionRuntimePreferencesResultSchema } from "../src/orvlet-protocol/index.ts";

test("defaults: force pushes are off and commits carry the default trailer", () => {
  assert.deepEqual(resolveGitAgentPolicy(undefined), DEFAULT_GIT_AGENT_POLICY);
  assert.deepEqual(resolveGitAgentPolicy({}), { allowForcePush: false, commitTrailer: DEFAULT_AGENT_COMMIT_TRAILER });
  assert.equal(DEFAULT_AGENT_COMMIT_TRAILER, "Co-authored-by: Orvlet <noreply@orvlet.invalid>");
});

test("the force-push setting resolves only from a real boolean", () => {
  assert.equal(resolveGitAgentPolicy({ allowAgentForcePush: true }).allowForcePush, true);
  assert.equal(resolveGitAgentPolicy({ allowAgentForcePush: false }).allowForcePush, false);
  assert.equal(resolveGitAgentPolicy({ allowAgentForcePush: "yes" as never }).allowForcePush, false);
  // An unusable field is dropped without discarding the other fields.
  const parsed = gitWorkflowSettingsSchema.parse({ allowAgentForcePush: "yes", worktreeBranchPrefix: "feature/" });
  assert.equal(parsed.allowAgentForcePush, undefined);
  assert.equal(parsed.worktreeBranchPrefix, "feature/");
});

test("co-author modes: default, custom with and without an address, off", () => {
  assert.equal(resolveGitAgentPolicy({ agentCommitCoAuthor: { mode: "default" } }).commitTrailer, DEFAULT_AGENT_COMMIT_TRAILER);
  assert.equal(resolveGitAgentPolicy({ agentCommitCoAuthor: { mode: "off" } }).commitTrailer, undefined);
  assert.equal(
    resolveGitAgentPolicy({ agentCommitCoAuthor: { mode: "custom", label: "Review Bot" } }).commitTrailer,
    "Co-authored-by: Review Bot <noreply@orvlet.invalid>",
  );
  assert.equal(
    resolveGitAgentPolicy({ agentCommitCoAuthor: { mode: "custom", label: "Review Bot <bot@example.com>" } }).commitTrailer,
    "Co-authored-by: Review Bot <bot@example.com>",
  );
  assert.equal(formatAgentCommitTrailer("  Ada  "), "Co-authored-by: Ada <noreply@orvlet.invalid>");
});

test("an invalid custom label falls back to the default instead of failing the settings", () => {
  for (const label of ["", "   ", "a\nb", "Name <not-an-address>", "<a@b.c>", "x".repeat(121), "Name <a@b.c> extra <d@e.f>"]) {
    assert.notEqual(validateAgentCommitCoAuthorLabel(label), null, JSON.stringify(label));
    const parsed = gitWorkflowSettingsSchema.parse({ agentCommitCoAuthor: { mode: "custom", label }, allowAgentForcePush: true });
    assert.equal(parsed.agentCommitCoAuthor, undefined, JSON.stringify(label));
    assert.equal(parsed.allowAgentForcePush, true);
    assert.equal(resolveGitAgentPolicy({ agentCommitCoAuthor: { mode: "custom", label } }).commitTrailer, DEFAULT_AGENT_COMMIT_TRAILER);
  }
  assert.equal(validateAgentCommitCoAuthorLabel("Orvlet"), null);
  assert.equal(validateAgentCommitCoAuthorLabel("Orvlet <noreply@example.com>"), null);
});

test("the runtime preference is strict and travels in the session runtime preferences", () => {
  assert.equal(gitAgentPolicySchema.safeParse({ allowForcePush: true, commitTrailer: DEFAULT_AGENT_COMMIT_TRAILER }).success, true);
  assert.equal(gitAgentPolicySchema.safeParse({ allowForcePush: true, commitTrailer: "Signed-off-by: X <x@y.z>" }).success, false);
  assert.equal(gitAgentPolicySchema.safeParse({ allowForcePush: true, commitTrailer: "Co-authored-by: A <a@b.c>\nX: y" }).success, false);
  assert.equal(gitAgentPolicySchema.safeParse({ allowForcePush: true, extra: 1 }).success, false);
  const base = { nativeSearchEnhancementsEnabled: true, askUserQuestionAutoResolutionEnabled: true, memoryEnabled: false };
  const parsed = orvletSessionRuntimePreferencesResultSchema.parse({
    ...base,
    gitAgentPolicy: { allowForcePush: false, commitTrailer: DEFAULT_AGENT_COMMIT_TRAILER },
  });
  assert.deepEqual(parsed.gitAgentPolicy, { allowForcePush: false, commitTrailer: DEFAULT_AGENT_COMMIT_TRAILER });
  assert.equal(orvletSessionRuntimePreferencesResultSchema.parse(base).gitAgentPolicy, undefined, "an older Host omits it");
});
