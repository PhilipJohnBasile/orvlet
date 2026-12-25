// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/dotDefaultAgentProfile.test.ts
// specs/dots.md and specs/agent-profiles.md: the saved new-task default applies to every draft
// without overriding a deliberate per-draft profile choice.
import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_MAIN_AGENT_PROFILE_ID,
  DOT_MAIN_AGENT_PROFILE_ID,
  ORCHESTRATOR_MAIN_AGENT_PROFILE_ID,
  resolveDefaultAgentProfileSetting,
} from "@orvlet/shared/agent-profiles";
import { appSettingsSchema } from "../../shared/src/validationAppSettings.js";
import { resolveDefaultAgentProfileEntry } from "../src/v4/composer/useSyncDefaultAgentProfile.js";
import {
  readDraftAgentProfileId,
  selectDraftAgentProfile,
  useDraftAgentProfileStore,
} from "../src/store/draftAgentProfileStore.js";

test("Bot can be the saved default while invalid settings still resolve to Default", () => {
  assert.equal(resolveDefaultAgentProfileSetting(DOT_MAIN_AGENT_PROFILE_ID), DOT_MAIN_AGENT_PROFILE_ID);
  assert.equal(resolveDefaultAgentProfileSetting("unknown"), DEFAULT_MAIN_AGENT_PROFILE_ID);
  assert.equal(appSettingsSchema.parse({ defaultAgentProfileId: DOT_MAIN_AGENT_PROFILE_ID }).defaultAgentProfileId, DOT_MAIN_AGENT_PROFILE_ID);
  assert.equal(appSettingsSchema.parse({ defaultAgentProfileId: "reviewer" }).defaultAgentProfileId, undefined);
  assert.deepEqual(resolveDefaultAgentProfileEntry(DOT_MAIN_AGENT_PROFILE_ID, "Orchestrator"), {
    profileId: DOT_MAIN_AGENT_PROFILE_ID,
    profileName: "Bot",
  });
  assert.deepEqual(resolveDefaultAgentProfileEntry(ORCHESTRATOR_MAIN_AGENT_PROFILE_ID, "Orchestrator"), {
    profileId: ORCHESTRATOR_MAIN_AGENT_PROFILE_ID,
    profileName: "Orchestrator",
  });
  assert.equal(resolveDefaultAgentProfileEntry(DEFAULT_MAIN_AGENT_PROFILE_ID, "Orchestrator"), null);
});

test("a Bot default seeds new drafts, explicit profile choices win, and reset restores Bot", () => {
  const store = useDraftAgentProfileStore.getState();
  store.reset("dot-default-test");
  store.setDefault({ profileId: DOT_MAIN_AGENT_PROFILE_ID, profileName: "Bot" });
  assert.equal(readDraftAgentProfileId("dot-default-test"), DOT_MAIN_AGENT_PROFILE_ID);

  store.choose("dot-default-test", { profileId: "reviewer", profileName: "Reviewer" });
  assert.equal(readDraftAgentProfileId("dot-default-test"), "reviewer");
  store.reset("dot-default-test");
  assert.equal(readDraftAgentProfileId("dot-default-test"), DOT_MAIN_AGENT_PROFILE_ID);
  assert.equal(selectDraftAgentProfile(useDraftAgentProfileStore.getState(), "dot-default-test")?.profileName, "Bot");

  store.setDefault(null);
  store.reset("dot-default-test");
});
