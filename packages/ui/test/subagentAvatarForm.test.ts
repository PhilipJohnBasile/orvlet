// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/subagentAvatarForm.test.ts
// Row 2338 (specs/agent-profiles.md): the Settings profile form seeds the avatar glyph from
// the profile being edited, so saving an edit keeps the `avatar:` frontmatter instead of
// dropping it; a profile without one starts empty (initials fallback).
import assert from "node:assert/strict";
import test from "node:test";
import type { AgentSummary } from "@orvlet/shared";
import { createSubagentFormInitialState } from "../src/settings/subagentFormState.js";

const base = {
  name: "release-helper",
  description: "Ships releases",
  color: "purple" as const,
  systemPrompt: "Be careful.",
  injectAgentsMd: true,
};

test("the profile form seeds the avatar glyph and keeps it across edits", () => {
  const withAvatar = createSubagentFormInitialState({ ...base, avatar: "RH" } as AgentSummary);
  assert.equal(withAvatar.avatar, "RH");
  assert.equal(withAvatar.name, "release-helper");

  const withoutAvatar = createSubagentFormInitialState(base as AgentSummary);
  assert.equal(withoutAvatar.avatar, "");

  const fresh = createSubagentFormInitialState(undefined);
  assert.equal(fresh.avatar, "");
});
