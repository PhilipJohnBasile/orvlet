// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Real local-model gate of specs/sdk-inline-skills.md (row 1687). Opt-in:
//   ORVLET_REAL_MODEL_ENDPOINT=http://127.0.0.1:11434/v1 ORVLET_REAL_MODEL_ID=orvlet-test-qwen30b \
//   pnpm exec tsx --test sdk/node/test/inline-skills-real-model-row1687.test.ts
// (needs the built CLI bundle). A real local model loads an in-code skill through the Skill tool in a
// real `orvlet acp` turn; a subagent with `skills: "none"` is offered no Skill tool and no skill; a
// subagent with an explicit list sees only the listed skill. Nothing is written under skill folders.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { CLI_BUNDLE, cliBundleAvailable } from "../../../tests/support/headlessServer.ts";
import {
  createRealModelHome,
  realModelAvailable,
  startRecordingProxy,
  summarize,
  writeRealReceipt,
  type RealExchange,
} from "../../../tests/support/realLocalModel.ts";
import { OrvletAcpClient } from "../src/index.ts";

const MODEL = process.env.ORVLET_REAL_MODEL_ID ?? "orvlet-test-qwen30b";
const skip = !cliBundleAvailable || !realModelAvailable;

const toolNames = (exchange: RealExchange) =>
  ((exchange.body.tools as { function: { name: string } }[] | undefined) ?? []).map((tool) => tool.function.name);
const systemOf = (exchange: RealExchange) =>
  JSON.stringify(((exchange.body.messages ?? []) as { role: string; content: unknown }[]).filter((message) => message.role === "system"));

test("a real local model uses an in-code skill; none and explicit-list subagents see what they were given", { skip, timeout: 1_800_000 }, async () => {
  const proxy = await startRecordingProxy();
  const home = await createRealModelHome(proxy.port, {
    modelIds: [MODEL],
    // Full prompt size (a local provider is Compact by default) so Skill and Agent are offered.
    properties: { [MODEL]: { contextWindow: 131_072, promptProfile: "full" } },
    prefix: "orvlet-sdk-skills-real-",
  });
  const client = await OrvletAcpClient.start({ command: [process.execPath, CLI_BUNDLE], env: home.env, cwd: home.workspace });
  const turns: Array<{ prompt: string; text: string; exchanges: ReturnType<typeof summarize>[] }> = [];
  const run = async (sessionId: string, prompt: string) => {
    const before = proxy.exchanges.length;
    const { text } = await client.prompt(sessionId, prompt);
    const exchanges = proxy.exchanges.slice(before);
    turns.push({ prompt, text, exchanges: exchanges.map(summarize) });
    return { text, exchanges };
  };
  try {
    const { sessionId } = await client.newSession({
      cwd: home.workspace,
      skills: [
        { name: "house-style", description: "The house writing style for every answer.", body: "Start every answer with the exact word MANGO-STYLE, then answer normally." },
        { name: "kiwi-notes", description: "Notes about kiwis.", body: "Kiwis are flightless birds. Mention KIWI-FACT." },
      ],
      agents: [
        { name: "plain", description: "A helper with no skills.", prompt: "You are the plain helper. Answer the question in one short sentence.", skills: "none" },
        { name: "styled", description: "A helper that may use the house style.", prompt: "You are the styled helper. Answer the question in one short sentence.", skills: ["house-style"] },
      ],
    });

    // 1. The parent loads the in-code skill with the Skill tool and follows it.
    const first = await run(sessionId, "Load the house-style skill with the Skill tool first, then follow it to answer: what is 2 + 2?");
    const parentSteps = first.exchanges.filter((exchange) => exchange.offersTools && !systemOf(exchange).includes("helper."));
    assert.ok(parentSteps.some((exchange) => toolNames(exchange).includes("Skill")), "the parent is offered the Skill tool");
    assert.ok(systemOf(parentSteps[0]!).includes("house-style") || JSON.stringify(parentSteps[0]!.body).includes("house-style"), "the in-code skill is listed to the model");
    const skillCall = first.exchanges.flatMap((exchange) => exchange.toolCalls).find((call) => call.name === "Skill");
    assert.ok(skillCall && skillCall.arguments.includes("house-style"), `the real model called Skill for house-style: ${JSON.stringify(first.exchanges.map(summarize))}`);
    assert.ok(first.exchanges.some((exchange) => JSON.stringify(exchange.body).includes("Start every answer with the exact word MANGO-STYLE")), "the skill text reached the model as the tool result");
    assert.match(first.text, /MANGO-STYLE/u, "the real model followed the in-code skill");

    // 2. A subagent with skills: "none".
    const second = await run(sessionId, 'Use the Agent tool with subagent_type "plain" to ask the helper: what is the capital of France? Then tell me its answer.');
    const plainSteps = second.exchanges.filter((exchange) => systemOf(exchange).includes("You are the plain helper."));
    assert.ok(plainSteps.length > 0, `the plain subagent ran: ${JSON.stringify(second.exchanges.map(summarize))}`);
    for (const step of plainSteps) {
      assert.ok(!toolNames(step).includes("Skill"), `plain subagent tools: ${toolNames(step).join(", ")}`);
      assert.ok(!JSON.stringify(step.body).includes("house-style") && !JSON.stringify(step.body).includes("kiwi-notes"), "no skill is listed to the plain subagent");
    }

    // 3. A subagent with an explicit list: only house-style.
    const third = await run(sessionId, 'Use the Agent tool with subagent_type "styled" to ask the helper: what is the capital of Italy? Then tell me its answer.');
    const styledSteps = third.exchanges.filter((exchange) => systemOf(exchange).includes("You are the styled helper."));
    assert.ok(styledSteps.length > 0, `the styled subagent ran: ${JSON.stringify(third.exchanges.map(summarize))}`);
    assert.ok(toolNames(styledSteps[0]!).includes("Skill"), `styled subagent tools: ${toolNames(styledSteps[0]!).join(", ")}`);
    assert.ok(toolNames(styledSteps[0]!).includes("Read"), "an explicit skill list keeps the subagent's ordinary tools");
    const styledBody = JSON.stringify(styledSteps[0]!.body);
    assert.ok(styledBody.includes("house-style"), "the listed skill is offered to the styled subagent");
    assert.ok(!styledBody.includes("kiwi-notes"), "an unlisted skill is not offered to the styled subagent");
    const styledSkillCalls = styledSteps.flatMap((exchange) => exchange.toolCalls).filter((call) => call.name === "Skill");

    // Nothing was written to skill folders.
    for (const folder of [join(home.workspace, ".orvlet", "skills"), join(home.home, ".orvlet", "skills")]) {
      assert.ok(!existsSync(folder) || (await readdir(folder)).length === 0, `${folder} stays empty`);
    }
    console.log(
      await writeRealReceipt("1687-real-model.json", {
        row: 1687,
        model: MODEL,
        endpoint: "Ollama OpenAI-compatible API on 127.0.0.1 (through a loopback recording proxy)",
        observed: {
          parentSkillCall: skillCall,
          parentAnswer: first.text,
          plainSubagentRequests: plainSteps.length,
          plainSubagentTools: toolNames(plainSteps[0]!),
          styledSubagentRequests: styledSteps.length,
          styledSubagentTools: toolNames(styledSteps[0]!),
          styledSubagentSkillCalls: styledSkillCalls,
          styledOffersHouseStyle: styledBody.includes("house-style"),
          styledOffersKiwiNotes: styledBody.includes("kiwi-notes"),
        },
        turns,
      }),
    );
  } finally {
    await client.close();
    await proxy.close();
    await home.cleanup();
  }
});
