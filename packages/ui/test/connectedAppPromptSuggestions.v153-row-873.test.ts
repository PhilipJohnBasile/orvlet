import assert from "node:assert/strict";
import test from "node:test";
import {
  connectedAppPromptSuggestions,
  hasConfiguredMcpServers,
  emptyComposerPromptSuggestions,
  MAX_EMPTY_COMPOSER_SUGGESTIONS,
} from "../src/v4/composer/connectedAppPromptSuggestions.js";
import type { AppleConnectorsStatus } from "@orvlet/shared";

const readyStatus = {
  supported: true,
  helperAvailable: true,
  usageDescriptionMissing: [],
  authorization: {
    calendar: "granted",
    reminders: "granted",
    contacts: "granted",
    notes: "granted",
    mail: "granted",
    messages: "granted",
    messages_send: "notDetermined",
    maps: "granted",
    music: "granted",
    shortcuts: "granted",
  },
} satisfies AppleConnectorsStatus;

test("connected-app suggestions require explicit enablement, helper availability, and read permission", () => {
  assert.deepEqual(connectedAppPromptSuggestions(undefined, readyStatus), []);
  assert.deepEqual(connectedAppPromptSuggestions(["calendar", "maps"], null), []);
  assert.deepEqual(connectedAppPromptSuggestions(["calendar", "maps"], { ...readyStatus, supported: false }), []);
  assert.deepEqual(connectedAppPromptSuggestions(["calendar", "maps"], { ...readyStatus, helperAvailable: false }), []);
  assert.deepEqual(
    connectedAppPromptSuggestions(["calendar", "reminders"], {
      ...readyStatus,
      authorization: { ...readyStatus.authorization, calendar: "denied", reminders: "notDetermined" },
    }),
    [],
  );
});

test("connected-app suggestions follow connector order and never infer Messages send permission", () => {
  const suggestions = connectedAppPromptSuggestions(
    ["shortcuts", "maps", "messages", "calendar", "messages_send", "not-a-connector"],
    readyStatus,
  );
  assert.deepEqual(suggestions, [
    "Summarize today's Calendar events and highlight anything I should prepare for",
    "Summarize recent Messages conversations and list any unanswered questions",
    "Find places for a need I describe using Maps",
    "List my available Shortcuts and suggest which fits a task I describe",
  ]);
});

test("empty composer combines both sources with a four-chip cap and source balance", () => {
  const project = ["project 1", "project 2", "project 3", "project 4"];
  const apps = ["app 1", "app 2", "app 3"];
  assert.deepEqual(emptyComposerPromptSuggestions(project, apps), ["project 1", "project 2", "app 1", "app 2"]);
  assert.deepEqual(emptyComposerPromptSuggestions(["project 1"], apps), ["project 1", "app 1", "app 2", "app 3"]);
  assert.deepEqual(emptyComposerPromptSuggestions([], apps), apps);
  assert.deepEqual(emptyComposerPromptSuggestions(project, []), project);
  const combined = emptyComposerPromptSuggestions(project, apps);
  assert.ok(combined.length <= MAX_EMPTY_COMPOSER_SUGGESTIONS);
  assert.deepEqual(emptyComposerPromptSuggestions(["same"], ["same"]), ["same"]);
});

test("the MCP status agent is needed only when the project lists a server that is not off (row 2842)", () => {
  assert.equal(hasConfiguredMcpServers([]), false);
  assert.equal(hasConfiguredMcpServers(undefined), false);
  assert.equal(hasConfiguredMcpServers([{ enabled: false }]), false);
  assert.equal(hasConfiguredMcpServers([{ enabled: false }, {}]), true);
  assert.equal(hasConfiguredMcpServers([{ enabled: true }]), true);
});
