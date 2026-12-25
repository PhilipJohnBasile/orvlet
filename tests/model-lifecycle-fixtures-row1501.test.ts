// Run with: pnpm exec tsx --test tests/model-lifecycle-fixtures-row1501.test.ts
// specs/model-capability-lifecycle.md (ledger row 1501, v290/v292/v297 cases): fixtures of current,
// restricted, planned, retired and access-ended models resolved per surface (ChatGPT app, API,
// cloud marketplace, this Mac); speeds never promised to a model on this Mac; the tool wire plan;
// separate context and output limits; and the schema of the new fields.
import assert from "node:assert/strict";
import test from "node:test";
import {
  describeModelLifecycleRecord,
  describeModelToolWire,
  mapProviderRequestOptions,
  modelLifecycleBadge,
  resolveModelLifecycle,
  resolveModelToolWire,
  resolveProviderSurface,
} from "../packages/provider/src/index.ts";
import {
  modelLifecycleRecordSchema,
  modelRequestControlsSchema,
  type ModelLifecycleRecord,
} from "../packages/shared/src/model-config.ts";

const TODAY = "2026-10-11";
const API = "https://api.example.invalid/v1";
const LOCAL = "http://127.0.0.1:11434/v1";
const BEDROCK = "https://bedrock-runtime.us-east-1.amazonaws.com";

// Fixtures: one model id with a record per surface, as a user would enter from dated notices.
const FIXTURES: Record<string, ModelLifecycleRecord[]> = {
  current: [{ surface: "api", stage: "current", date: "2026-08-07" }],
  restricted: [{ surface: "api", stage: "preview", restricted: true, source: "https://example.invalid/preview" }],
  planned: [{ surface: "api", stage: "planned", date: "2026-12-01" }],
  // Retired in the ChatGPT app only; the API keeps it until a later shutdown; local weights untouched.
  chatgptRetired: [
    { surface: "chatgpt", stage: "retired", date: "2026-02-13" },
    { surface: "api", stage: "deprecated", date: "2027-02-13" },
  ],
  apiRetired: [{ surface: "api", stage: "deprecated", date: "2026-10-01" }],
  // A partnership or credit grant that ended: not available, whatever the stage says.
  creditsEnded: [{ surface: "cloud-marketplace", stage: "current", accessEnds: "2026-09-30", note: "Launch credits" }],
  creditsRunning: [{ surface: "api", stage: "current", accessEnds: "2026-12-31" }],
};

function badge(records: ModelLifecycleRecord[], baseUrl: string, credentialSourceType?: "aws") {
  const surface = resolveProviderSurface({ baseUrl, ...(credentialSourceType ? { credentialSourceType } : {}) });
  return modelLifecycleBadge(resolveModelLifecycle({ records, surface, today: TODAY }));
}

test("fixtures resolve per surface: the provider's own record only, dated and honest", () => {
  assert.equal(badge(FIXTURES.current!, API), undefined, "current needs no badge");
  assert.equal(badge(FIXTURES.restricted!, API), "Preview · Restricted access");
  assert.equal(badge(FIXTURES.planned!, API), "Planned for Dec 1, 2026");
  assert.equal(badge(FIXTURES.apiRetired!, API), "Retired", "a passed shutdown date is retired");
  assert.equal(badge(FIXTURES.chatgptRetired!, API), "Shuts down Feb 13, 2027", "the ChatGPT retirement does not apply to the API");
  assert.equal(badge(FIXTURES.chatgptRetired!, LOCAL), undefined, "nor to a model on this Mac");
  assert.equal(badge(FIXTURES.creditsEnded!, BEDROCK, "aws"), "Access ended Sep 30, 2026");
  assert.equal(badge(FIXTURES.creditsEnded!, API), undefined, "marketplace credits say nothing about the API");
  assert.equal(badge(FIXTURES.creditsRunning!, API), undefined);
  const running = resolveModelLifecycle({ records: FIXTURES.creditsRunning!, surface: "api", today: TODAY }).current!;
  assert.equal(running.accessEnded, false);
  assert.match(describeModelLifecycleRecord(running), /ends on Dec 31, 2026\.$/u);
  const ended = resolveModelLifecycle({ records: FIXTURES.creditsEnded!, surface: "cloud-marketplace", today: TODAY }).current!;
  assert.match(describeModelLifecycleRecord(ended), /ended on Sep 30, 2026; it is not available on a cloud marketplace for this account\.$/u);
  // The record's day itself counts as ended.
  assert.equal(resolveModelLifecycle({ records: FIXTURES.creditsEnded!, surface: "cloud-marketplace", today: "2026-09-30" }).current?.accessEnded, true);
  assert.equal(resolveModelLifecycle({ records: FIXTURES.creditsEnded!, surface: "cloud-marketplace", today: "2026-09-29" }).current?.accessEnded, false);
  // Elsewhere records are listed, never applied.
  const elsewhere = resolveModelLifecycle({ records: FIXTURES.chatgptRetired!, surface: "local", today: TODAY }).elsewhere;
  assert.deepEqual(elsewhere.map((record) => [record.surface, record.effectiveStage]), [["chatgpt", "retired"], ["api", "deprecated"]]);
});

test("a model on this Mac is never sent a provider speed unless its declaration lists it", () => {
  const local = mapProviderRequestOptions({ apiType: "openai-chat-completions", baseUrl: LOCAL, options: { serviceTier: "priority", verbosity: "low" } });
  assert.deepEqual(local.fields.map((field) => field.option), ["verbosity"]);
  assert.match(local.ignored[0]!.message, /^Not sent: Fast speed is a cloud provider's processing tier, and this provider runs on this Mac or the local network/u);
  // A forwarding proxy on this Mac: the user declares the speed, and it is sent.
  const proxy = mapProviderRequestOptions({
    apiType: "openai-chat-completions",
    baseUrl: "http://127.0.0.1:4000/v1",
    options: { serviceTier: "priority" },
    modelControls: { serviceTiers: ["priority"] },
  });
  assert.deepEqual(proxy.fields.map((field) => [field.path.join("."), field.value]), [["service_tier", "priority"]]);
  // Ultrafast stays cloud-only even when declared.
  const ultrafast = mapProviderRequestOptions({ apiType: "openai-responses", baseUrl: LOCAL, options: { serviceTier: "ultrafast" }, modelControls: { serviceTiers: ["ultrafast"] } });
  assert.equal(ultrafast.fields.length, 0);
  // Cloud: unchanged; the chosen tier is sent verbatim (no alias rewriting).
  const cloud = mapProviderRequestOptions({ apiType: "openai-responses", baseUrl: API, options: { serviceTier: "flex" } });
  assert.deepEqual(cloud.fields.map((field) => [field.path.join("."), field.value]), [["service_tier", "flex"]]);
});

test("independent controls: effort, answer length and speed map to separate fields; unsupported combinations are not sent", () => {
  const mapped = mapProviderRequestOptions({
    apiType: "openai-responses",
    baseUrl: API,
    options: { serviceTier: "priority", verbosity: "high", reasoningSummary: "auto" },
    modelControls: { serviceTiers: ["priority", "default"] },
  });
  assert.deepEqual(mapped.fields.map((field) => field.path.join(".")), ["service_tier", "text.verbosity", "text.format.type", "reasoning.summary"]);
  // Reasoning summary only joins a request that carries a reasoning object (the effort).
  assert.deepEqual(mapped.fields.find((field) => field.option === "reasoningSummary")?.onlyWhenPresent, ["reasoning"]);
  // A combination the model's declaration refuses is reported, never sent.
  const refused = mapProviderRequestOptions({
    apiType: "openai-responses",
    baseUrl: API,
    options: { serviceTier: "flex", verbosity: "low" },
    modelControls: { serviceTiers: ["default"], verbosity: false },
  });
  assert.equal(refused.fields.length, 0);
  assert.equal(refused.ignored.length, 2);
});

test("the tool wire plan follows the declaration and the API format, never the model name", () => {
  assert.deepEqual(resolveModelToolWire({ apiType: "openai-responses", modelControls: null }), { applyPatch: "function", shell: "function", notes: [] });
  assert.deepEqual(resolveModelToolWire({ apiType: "openai-responses", modelControls: { nativeTools: ["shell"] } }), {
    applyPatch: "function",
    shell: "native",
    notes: [],
  });
  assert.equal(resolveModelToolWire({ apiType: "openai-responses", modelControls: { customTools: true } }).applyPatch, "grammar");
  const both = resolveModelToolWire({ apiType: "openai-responses", modelControls: { customTools: true, nativeTools: ["apply_patch"] } });
  assert.equal(both.applyPatch, "native");
  assert.equal(both.notes.length, 1);
  const anthropic = resolveModelToolWire({ apiType: "anthropic-messages", credentialSourceType: "aws", modelControls: { nativeTools: ["apply_patch"] } });
  assert.deepEqual(anthropic, {
    applyPatch: "function",
    shell: "function",
    notes: ["Not sent: Anthropic Messages on Bedrock has no native apply_patch tool; ApplyPatch is sent as a JSON function tool."],
  });
  assert.deepEqual(describeModelToolWire(resolveModelToolWire({ apiType: "openai-responses", modelControls: { nativeTools: ["apply_patch", "shell"] } })), [
    "ApplyPatch is sent as the native apply_patch tool; the model's apply_patch_call items run through ApplyPatch with its approvals.",
    "Bash is sent as the native shell tool; the model's shell_call items run through Bash with its approvals and working folder.",
  ]);
});

test("schema: native tools and access end dates are validated", () => {
  assert.equal(modelRequestControlsSchema.safeParse({ nativeTools: ["apply_patch", "shell"] }).success, true);
  assert.equal(modelRequestControlsSchema.safeParse({ nativeTools: ["apply_patch", "apply_patch"] }).success, false);
  assert.equal(modelRequestControlsSchema.safeParse({ nativeTools: ["local_shell"] }).success, false);
  assert.equal(modelLifecycleRecordSchema.safeParse({ surface: "api", stage: "current", accessEnds: "2026-12-31" }).success, true);
  assert.equal(modelLifecycleRecordSchema.safeParse({ surface: "api", stage: "current", accessEnds: "2026-02-30" }).success, false);
  assert.equal(modelLifecycleRecordSchema.safeParse({ surface: "api", stage: "current", accessEnds: "soon" }).success, false);
});
