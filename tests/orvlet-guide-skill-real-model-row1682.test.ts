// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Real local-model gate of specs/orvlet-guide-skill.md (row 1682). Opt-in (macOS; needs the built
// CLI bundle):
//   ORVLET_REAL_MODEL_ENDPOINT=http://127.0.0.1:11434/v1 ORVLET_REAL_MODEL_ID=orvlet-test-qwen30b \
//   pnpm exec tsx --test tests/orvlet-guide-skill-real-model-row1682.test.ts
// The real `orvlet acp` agent runs under a macOS sandbox profile that denies every network
// connection except loopback (the local model's recording proxy). A real local model answers the
// automatic-compaction question from the bundled guide docs with the Settings path and the Source
// line, and answers an unrelated question with the not-covered sentence.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import test from "node:test";
import { promisify } from "node:util";
import { CLI_BUNDLE, cliBundleAvailable } from "./support/headlessServer.ts";
import { createRealModelHome, realModelAvailable, startRecordingProxy, summarize, writeRealReceipt } from "./support/realLocalModel.ts";
import { OrvletAcpClient } from "../sdk/node/src/index.ts";

const run = promisify(execFile);
const MODEL = process.env.ORVLET_REAL_MODEL_ID ?? "orvlet-test-qwen30b";
const SANDBOX = "/usr/bin/sandbox-exec";
const skip = !cliBundleAvailable || !realModelAvailable || !existsSync(SANDBOX);
/** Everything allowed except network connections to anything but loopback. */
const NO_NETWORK_PROFILE = [
  "(version 1)",
  "(allow default)",
  "(deny network-outbound)",
  '(allow network-outbound (remote ip "localhost:*"))',
  "(allow network-outbound (remote unix-socket))",
].join("\n");
const COVERED = "In Orvlet, how do I change the automatic compaction threshold?";
const UNRELATED = "In Orvlet, where is the setting for the karaoke lyrics scroll speed?";

test("with networking denied, a real local model answers from the bundled Orvlet guide docs", { skip, timeout: 1_800_000 }, async () => {
  // The profile really blocks the network: a sandboxed HTTPS request fails, a loopback one works.
  const blocked = await run(SANDBOX, ["-p", NO_NETWORK_PROFILE, "/usr/bin/curl", "-sS", "-m", "10", "-o", "/dev/null", "https://example.com"]).then(
    () => "connected",
    (error: { stderr?: string }) => String(error.stderr ?? error).trim(),
  );
  assert.notEqual(blocked, "connected", "the sandbox profile must deny outbound network");

  const proxy = await startRecordingProxy();
  const home = await createRealModelHome(proxy.port, {
    modelIds: [MODEL],
    // Full prompt size (a local provider is Compact by default) so the Skill tool is offered.
    properties: { [MODEL]: { contextWindow: 131_072, promptProfile: "full" } },
    prefix: "orvlet-guide-real-",
  });
  const loopback = await run(SANDBOX, ["-p", NO_NETWORK_PROFILE, "/usr/bin/curl", "-sS", "-m", "10", `${proxy.baseUrl}/models`]).then(
    () => "reachable",
    (error: { stderr?: string }) => String(error.stderr ?? error).trim(),
  );
  assert.equal(loopback, "reachable", "the sandbox allows the loopback model");
  const client = await OrvletAcpClient.start({
    command: [SANDBOX, "-p", NO_NETWORK_PROFILE, process.execPath, CLI_BUNDLE],
    env: home.env,
    cwd: home.workspace,
  });
  const turns: Array<{ prompt: string; text: string; toolCalls: Array<{ name: string; arguments: string }>; exchanges: ReturnType<typeof summarize>[] }> = [];
  try {
    for (const prompt of [COVERED, UNRELATED]) {
      // A new session per question, so the second answer is not drawn from the first.
      const { sessionId } = await client.newSession({ cwd: home.workspace });
      const before = proxy.exchanges.length;
      const { text } = await client.prompt(sessionId, prompt);
      const exchanges = proxy.exchanges.slice(before);
      turns.push({ prompt, text, toolCalls: exchanges.flatMap((exchange) => exchange.toolCalls), exchanges: exchanges.map(summarize) });
    }
    console.log(
      await writeRealReceipt("1682-real-model.json", {
        row: 1682,
        model: MODEL,
        endpoint: "Ollama OpenAI-compatible API on 127.0.0.1 (through a loopback recording proxy)",
        networking: { sandboxProfile: NO_NETWORK_PROFILE, httpsProbe: blocked, loopbackProbe: loopback },
        guideListedToModel: proxy.exchanges.some((exchange) => exchange.offersTools && JSON.stringify(exchange.body).includes("orvlet-guide")),
        turns,
      }),
    );
    const [covered, unrelated] = turns as [(typeof turns)[number], (typeof turns)[number]];
    for (const turn of turns) {
      assert.ok(
        turn.toolCalls.some((call) => call.name === "Skill" && call.arguments.includes("orvlet-guide")),
        `the guide skill was loaded: ${JSON.stringify(turn.toolCalls)}`,
      );
      assert.ok(!turn.toolCalls.some((call) => /^Web(Search|Fetch)$/u.test(call.name)), "no web tool was used");
    }
    assert.match(covered.text, /Agent behavior/u, covered.text);
    assert.match(covered.text, /Automatic compaction/iu, covered.text);
    assert.match(covered.text, /Source: specs\/[a-z0-9-]+\.md/u, covered.text);
    assert.match(unrelated.text, /(don't|do not|doesn't|does not) cover|not covered/iu, unrelated.text);
  } finally {
    await client.close();
    await proxy.close();
    await home.cleanup();
  }
});
