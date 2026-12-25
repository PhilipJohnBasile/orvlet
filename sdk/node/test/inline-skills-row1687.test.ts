// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Run with: pnpm exec tsx --test sdk/node/test/inline-skills-row1687.test.ts (from the repository
// root; needs the built CLI bundle). specs/sdk-inline-skills.md (row 1687): in-code skills and
// subagents sent by the SDK reach a real `orvlet acp` turn; invalid ones never leave the program.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import {
  CLI_BUNDLE,
  cliBundleAvailable,
  createTestHome,
  startFakeModel,
  type FakeModel,
  type TestHome,
} from "../../../tests/support/headlessServer.ts";
import { OrvletAcpClient, OrvletAcpError, validateInlineDefinitions } from "../src/index.ts";

const skip = !cliBundleAvailable;
let model: FakeModel;
let home: TestHome;

before(async () => {
  if (skip) return;
  model = await startFakeModel([], {
    respond: (body) => {
      const users = ((body.messages ?? []) as { role: string; content: unknown }[]).filter((entry) => entry.role === "user");
      const last = users.at(-1)?.content;
      return typeof last === "string" && last.includes("memory extraction subagent") ? { text: ["Done."] } : undefined;
    },
  });
  home = await createTestHome(model.port, "orvlet-sdk-skills-");
  // Full prompt size (a local provider is Compact by default) so Skill and Agent are offered.
  const path = join(home.home, ".orvlet", "v2", "provider_config.json");
  const config = JSON.parse(await readFile(path, "utf8"));
  const provider = config.config.providerConfigRules.providerRules[0];
  config.config.modelConfigRules ??= { providerModelRules: [], manualProviderModelRules: [] };
  config.config.modelConfigRules.providerModelRules = [
    { providerId: provider.providerId, modelId: provider.config.personalModelIds[0], config: { properties: { contextWindow: 131_072, promptProfile: "full" } } },
  ];
  await writeFile(path, JSON.stringify(config));
});

after(async () => {
  if (skip) return;
  await model?.close();
  await home?.cleanup();
});

test("invalid in-code definitions are rejected before anything is sent", () => {
  assert.throws(() => validateInlineDefinitions({ skills: [{ name: "Bad Name", description: "x", body: "y" }] }), OrvletAcpError);
  assert.throws(
    () => validateInlineDefinitions({ skills: [{ name: "a", description: "x", body: "y" }, { name: "a", description: "x", body: "y" }] }),
    /Two in-code skills/u,
  );
  assert.throws(
    () => validateInlineDefinitions({ agents: [{ name: "h", description: "x", prompt: "p" }, { name: "h", description: "x", prompt: "p" }] }),
    /Two in-code agents/u,
  );
  validateInlineDefinitions({ skills: [{ name: "ok-skill", description: "x", body: "y" }], agents: [{ name: "helper", description: "x", prompt: "p", skills: "none" }] });
});

test("an in-code skill is used in a real orvlet acp turn and a subagent with none cannot see it", { skip, timeout: 180_000 }, async () => {
  const client = await OrvletAcpClient.start({ command: [process.execPath, CLI_BUNDLE], env: home.env, cwd: home.workspace });
  try {
    const { sessionId } = await client.newSession({
      cwd: home.workspace,
      skills: [{ name: "house-style", description: "The house writing style.", body: "Write MANGO-STYLE in every answer." }],
      agents: [{ name: "plain", description: "A helper without skills.", prompt: "You are the plain helper.", skills: "none" }],
    });
    model.script.push(
      { toolCall: { id: "call_house", name: "Skill", arguments: { skill: "house-style" } } },
      { text: ["MANGO-STYLE answer."] },
    );
    let before = model.turnRequests.length;
    const result = await client.prompt(sessionId, "Answer in the house style");
    assert.equal(result.text, "MANGO-STYLE answer.");
    const followUp = model.turnRequests.slice(before).find((body) => JSON.stringify(body).includes("call_house") && JSON.stringify(body).includes("Write MANGO-STYLE"));
    assert.ok(followUp, "the skill text reached the model as the Skill tool result");

    model.script.push(
      { toolCall: { id: "call_plain", name: "Agent", arguments: { description: "Plain", prompt: "Help", subagent_type: "plain" } } },
      { text: ["Plain help."] },
      { text: ["Done with the helper."] },
    );
    before = model.turnRequests.length;
    await client.prompt(sessionId, "Ask the plain helper");
    const child = model.turnRequests.slice(before).find((body) => JSON.stringify(body).includes("You are the plain helper."));
    assert.ok(child, "the subagent ran");
    const tools = ((child.tools as { function: { name: string } }[] | undefined) ?? []).map((tool) => tool.function.name);
    assert.ok(!tools.includes("Skill"), `subagent tools: ${tools.join(", ")}`);
    assert.ok(!JSON.stringify(child).includes("house-style"));

    // A clash with an in-code agent name of a built-in subagent is refused by the agent.
    await assert.rejects(
      client.newSession({ cwd: home.workspace, agents: [{ name: "Explore", description: "x", prompt: "p" }] }),
      (error: unknown) => error instanceof OrvletAcpError && error.code === -32602,
    );
  } finally {
    await client.close();
  }
});
