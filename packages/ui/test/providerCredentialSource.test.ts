// Run with: pnpm --dir packages/ui exec tsx --test test/providerCredentialSource.test.ts
// specs/cloud-provider-credentials.md: the provider card's Authentication draft and request options.
import assert from "node:assert/strict";
import test from "node:test";
import {
  availableSourceChoices,
  draftFromSource,
  joinStoredAwsKeys,
  parseHelperCommand,
  sourceFromDraft,
} from "../src/settings/model-provider-section/providerCredentialSourceDraft.js";
import { REQUEST_OPTION_CHOICES, requestOptionChoices, withRequestOption } from "../src/settings/model-provider-section/ProviderRequestOptionsField.js";

test("only the sources an API format accepts are offered, and none next to a key pool", () => {
  assert.deepEqual(availableSourceChoices("bedrock-converse", false), ["api-key", "command", "aws"]);
  assert.deepEqual(availableSourceChoices("anthropic-messages", false), ["api-key", "command", "aws", "google-adc"]);
  assert.deepEqual(availableSourceChoices("openai-chat-completions", false), ["api-key", "command", "google-adc"]);
  assert.deepEqual(availableSourceChoices("openai-responses", false), ["api-key", "command"]);
  assert.deepEqual(availableSourceChoices("anthropic-messages", true), ["api-key"]);
});

test("drafts round-trip saved sources and validate what the user typed", () => {
  const helper = { type: "command" as const, command: ["/usr/local/bin/get-key", "--profile", "work"], ttlSeconds: 60, timeoutMs: 5_000 };
  assert.deepEqual(sourceFromDraft(draftFromSource(helper)), helper);
  const aws = { type: "aws" as const, region: "eu-west-3", keys: "profile" as const, profile: "team" };
  assert.deepEqual(sourceFromDraft(draftFromSource(aws)), aws);
  const adc = { type: "google-adc" as const, credentialsFile: "/Users/me/sa.json" };
  assert.deepEqual(sourceFromDraft(draftFromSource(adc)), adc);
  assert.equal(sourceFromDraft(draftFromSource(null)), null, "API key removes the source");

  const base = draftFromSource(null);
  assert.match(String(sourceFromDraft({ ...base, choice: "command" })), /helper program/u);
  assert.match(String(sourceFromDraft({ ...base, choice: "command", commandText: "/bin/x", timeoutSeconds: "0.5" })), /timeout between 1 and 120/u);
  assert.match(String(sourceFromDraft({ ...base, choice: "command", commandText: "/bin/x", ttl: "-1" })), /cache time/u);
  assert.match(String(sourceFromDraft({ ...base, choice: "aws", region: "" })), /AWS region/u);
  assert.match(String(sourceFromDraft({ ...base, choice: "aws", region: "us-east-1", profile: "has space" })), /profile name/u);
  assert.deepEqual(sourceFromDraft({ ...base, choice: "aws", region: "us-east-1", awsKeys: "stored", profile: "ignored" }), {
    type: "aws",
    region: "us-east-1",
    keys: "stored",
  });
  assert.match(String(sourceFromDraft({ ...base, choice: "google-adc", credentialsFile: "sa.json" })), /absolute file path/u);
  assert.deepEqual(parseHelperCommand("  /bin/helper \n\n--flag\n  two words  \n"), ["/bin/helper", "--flag", "two words"]);
  assert.equal(joinStoredAwsKeys(" AKIDEXAMPLE ", "secret", ""), "AKIDEXAMPLE:secret");
  assert.equal(joinStoredAwsKeys("AKIDEXAMPLE", "secret", "token"), "AKIDEXAMPLE:secret:token");
});

test("request options change one value at a time and clear to null", () => {
  assert.deepEqual(withRequestOption(null, "serviceTier", "priority"), { serviceTier: "priority" });
  assert.deepEqual(withRequestOption({ serviceTier: "priority" }, "verbosity", "low"), { serviceTier: "priority", verbosity: "low" });
  assert.deepEqual(withRequestOption({ serviceTier: "priority", verbosity: "low" }, "serviceTier", "unset"), { verbosity: "low" });
  assert.equal(withRequestOption({ verbosity: "low" }, "verbosity", "unset"), null);
});

test("the Speed choices offer every tier, including Ultrafast", () => {
  assert.deepEqual(
    REQUEST_OPTION_CHOICES.serviceTier.values.map((choice) => [choice.value, choice.label]),
    [
      ["priority", "Fast"],
      ["default", "Standard"],
      ["flex", "Economy"],
      ["ultrafast", "Ultrafast"],
    ],
  );
  assert.deepEqual(withRequestOption(null, "serviceTier", "ultrafast"), { serviceTier: "ultrafast" });
});

test("Ultrafast is offered only for a cloud Responses endpoint", () => {
  const speeds = (provider: Parameters<typeof requestOptionChoices>[1]) =>
    requestOptionChoices("serviceTier", provider).map((choice) => choice.value);
  const cloud = "https://api.example.invalid/v1";
  assert.deepEqual(speeds({ apiType: "openai-responses", baseUrl: cloud }), ["priority", "default", "flex", "ultrafast"]);
  assert.deepEqual(speeds({ apiType: "openai-chat-completions", baseUrl: cloud }), ["priority", "default", "flex"]);
  assert.deepEqual(speeds({ apiType: "openai-responses", baseUrl: "http://127.0.0.1:11434/v1" }), ["priority", "default", "flex"]);
  assert.deepEqual(speeds({ apiType: "openai-responses", baseUrl: "http://192.168.1.20:8080/v1" }), ["priority", "default", "flex"]);
  assert.deepEqual(speeds({ apiType: "openai-responses", baseUrl: cloud, templateId: "orvlet-engine" }), ["priority", "default", "flex"]);
  // A value saved earlier stays listed so the card can show it with its "Not sent" note.
  assert.deepEqual(speeds({ apiType: "openai-responses", baseUrl: "http://127.0.0.1:0/v1", current: "ultrafast" }), ["priority", "default", "flex", "ultrafast"]);
  assert.equal(requestOptionChoices("verbosity", { apiType: "openai-responses" }).length, 3);
});
