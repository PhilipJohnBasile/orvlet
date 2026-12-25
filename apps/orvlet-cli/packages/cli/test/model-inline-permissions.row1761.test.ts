// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/model-inline-permissions.row1761.test.ts
// Row 1761 (specs/tui-v537-cli-refresh.md): `/model <name> [effort] [speed]` and `/permissions <profile>` apply
// the choice directly, and an unknown value is answered with the valid ones without changing anything.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createCommandCenter } from "../src/command-center/create.ts";
import { parseInlineModelArgs } from "../src/command-center/model-inline.ts";

type Reply = { response?: string; model?: string; mode?: string; exitCode?: number };

const levels = (...values: string[]) => values.map((value) => ({ value, label: value }));
const OPTIONS = [
  {
    ref: { providerId: "local", modelId: "alpha-7b" },
    label: "Alpha 7B",
    providerLabel: "Local",
    reasoning: { levels: levels("low", "medium", "high"), defaultLevel: "medium" },
    properties: {},
  },
  {
    ref: { providerId: "cloud", modelId: "beta-large" },
    label: "Beta Large",
    providerLabel: "Cloud",
    reasoning: { levels: levels("minimal", "deep"), defaultLevel: "minimal" },
    properties: {},
  },
  {
    ref: { providerId: "cloud", modelId: "beta-small" },
    label: "Beta Small",
    providerLabel: "Cloud",
    reasoning: { levels: levels("minimal"), defaultLevel: "minimal" },
    properties: {},
  },
];

function harness(opts: { tierAvailable?: boolean } = {}) {
  const calls = { models: [] as unknown[], tiers: [] as string[], modes: [] as string[] };
  let mode = "build";
  let model = "local/alpha-7b";
  let level = "medium";
  const app = {
    sessionId: "s",
    traceId: "t",
    getModel: () => model,
    getThoughtLevel: () => level,
    listModels: async () => OPTIONS,
    setModel: async (selection: { providerId: string; modelId: string; options: { reasoningLevel: string } }) => {
      calls.models.push(selection);
      model = `${selection.providerId}/${selection.modelId}`;
      level = selection.options.reasoningLevel;
      return { model, thoughtLevel: level };
    },
    listThoughtLevels: async () => levels("low"),
    runtime: {
      setTaskServiceTier: async (tier: string) => {
        calls.tiers.push(tier);
        return opts.tierAvailable === false ? { status: "unavailable" as const } : { status: "applied" as const, changed: true };
      },
    },
    submitPrompt: async () => ({ response: "model" }),
  };
  const submit = createCommandCenter({
    getApp: async () => app as never,
    getMode: () => mode as never,
    setMode: async (next: string) => {
      calls.modes.push(next);
      mode = next;
      return next as never;
    },
    resumeApp: async () => {
      throw new Error("not used");
    },
  } as never);
  return { calls, run: async (text: string) => (await submit({ text } as never, {} as never)) as Reply };
}

test("/model <name> [effort] [speed] resolves ids, suffixes and labels and applies effort and speed", async () => {
  const { calls, run } = harness();
  const full = await run("/model beta-large deep fast");
  assert.match(full.response ?? "", /Model switched to cloud\/beta-large \(deep, speed fast\)\./u);
  assert.deepEqual(calls.models.at(-1), { providerId: "cloud", modelId: "beta-large", options: { reasoningLevel: "deep" } });
  assert.deepEqual(calls.tiers, ["priority"]);

  const byId = await run("/model local/alpha-7b high");
  assert.match(byId.response ?? "", /Model switched to local\/alpha-7b \(high\)\./u);
  const speedFirst = await run("/model alpha flex low");
  assert.match(speedFirst.response ?? "", /\(low, speed flex\)/u);
  assert.deepEqual(calls.tiers, ["priority", "flex"]);
  const defaults = await run("/model beta-small");
  assert.match(defaults.response ?? "", /cloud\/beta-small \(minimal\)/u, "effort defaults to the model's default");
});

test("an unknown model, effort or speed lists the valid values and changes nothing", async () => {
  const { calls, run } = harness();
  const unknownModel = await run("/model gamma");
  assert.equal(unknownModel.exitCode, 1);
  assert.match(unknownModel.response ?? "", /Unknown model: gamma\. Available models: local\/alpha-7b, cloud\/beta-large, cloud\/beta-small\./u);
  const ambiguous = await run("/model beta");
  assert.match(ambiguous.response ?? "", /Several models match "beta": cloud\/beta-large, cloud\/beta-small\. Use provider\/model\./u);
  const badEffort = await run("/model alpha-7b ultra");
  assert.match(badEffort.response ?? "", /Unknown effort or speed: ultra\. Valid efforts for local\/alpha-7b: low, medium, high\. Valid speeds: fast, standard, flex, auto\./u);
  const repeated = await run("/model alpha-7b low high");
  assert.match(repeated.response ?? "", /Unknown effort or speed: high|Repeated: high/u);
  const twoSpeeds = await run("/model alpha-7b fast flex");
  assert.match(twoSpeeds.response ?? "", /Repeated: flex/u);
  assert.deepEqual(calls.models, [], "no model was changed");
  assert.deepEqual(calls.tiers, [], "no speed was changed");
});

test("a speed the task cannot store is reported and the model still switches", async () => {
  const { calls, run } = harness({ tierAvailable: false });
  const reply = await run("/model alpha-7b low fast");
  assert.match(reply.response ?? "", /Model switched to local\/alpha-7b \(low\)\./u);
  assert.match(reply.response ?? "", /The speed could not be saved for this task and was not changed/u);
  assert.equal(calls.models.length, 1);
});

test("the inline parser is pure and checks the model's own effort list", () => {
  const ok = parseInlineModelArgs("beta-large DEEP auto", OPTIONS as never);
  assert.equal(ok.ok && ok.selection.options?.reasoningLevel, "deep");
  assert.equal(ok.ok && ok.speed?.tier, "inherit");
  const wrong = parseInlineModelArgs("beta-small high", OPTIONS as never);
  assert.equal(wrong.ok, false);
  assert.match(wrong.ok ? "" : wrong.message, /Valid efforts for cloud\/beta-small: minimal/u);
});

test("/permissions applies a profile or alias directly and names the valid ones when unknown", async () => {
  const { calls, run } = harness();
  const listing = await run("/permissions");
  assert.match(listing.response ?? "", /Current permission profile: build\./u);
  assert.match(listing.response ?? "", /- yolo \(full-access\)/u);
  const plan = await run("/permissions plan");
  assert.equal(plan.mode, "plan");
  assert.match(plan.response ?? "", /Permission profile switched to plan \(read-only\)\./u);
  const alias = await run("/permissions full-access");
  assert.equal(alias.mode, "yolo");
  const bad = await run("/permissions admin");
  assert.equal(bad.exitCode, 1);
  assert.match(bad.response ?? "", /Unknown permission profile: admin\. Valid profiles: plan \(read-only\), build \(ask\), edit \(auto-edit\), yolo \(full-access\)\./u);
  assert.deepEqual(calls.modes, ["plan", "yolo"], "the unknown profile changed nothing");
});
