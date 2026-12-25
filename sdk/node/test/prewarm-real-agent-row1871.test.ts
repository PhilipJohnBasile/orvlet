// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Run with: pnpm exec tsx --test sdk/node/test/prewarm-real-agent-row1871.test.ts (from the repository
// root; needs the built CLI bundle). Prewarmed agent process (specs/sdk-embedding.md, "Prewarmed agent
// process"; ledger row 1871) against the real `orvlet acp` with a scripted model on 127.0.0.1 and an
// isolated HOME: the spare is initialized before any folder is known, a claim binds the folder, the
// session answers a real prompt through the scripted model, and the claimed session opens faster than a
// cold start.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import {
  CLI_BUNDLE,
  cliBundleAvailable,
  createTestHome,
  startFakeModel,
  type FakeModel,
  type TestHome,
} from "../../../tests/support/headlessServer.ts";
import { OrvletAcpClient, prewarmAgent, unclaimedSpareCount } from "../src/index.ts";

const skip = !cliBundleAvailable;
let model: FakeModel;
let home: TestHome;

before(async () => {
  if (skip) return;
  model = await startFakeModel([]);
  home = await createTestHome(model.port, "orvlet-sdk-prewarm-");
});

after(async () => {
  if (skip) return;
  await model?.close();
  await home?.cleanup();
});

test("a spare real agent is claimed for a folder, answers a prompt, and opens its session faster than a cold start", { skip, timeout: 240_000 }, async () => {
  const options = { command: [process.execPath, CLI_BUNDLE], env: home.env, cwd: home.workspace };
  const spare = await prewarmAgent(options);
  assert.equal(unclaimedSpareCount(), 1);
  assert.equal(spare.available, true);

  const claimStart = Date.now();
  const claimed = await spare.claim({ cwd: home.workspace });
  const claimMs = Date.now() - claimStart;
  assert.equal(unclaimedSpareCount(), 0);
  model.script.push({ text: ["The spare agent answered."] });
  const result = await claimed.client.prompt(claimed.sessionId, "Say something");
  assert.equal(result.stopReason, "end_turn");
  assert.match(result.text, /The spare agent answered\./u);

  const coldStart = Date.now();
  const cold = await OrvletAcpClient.start(options);
  await cold.newSession({ cwd: home.workspace });
  const coldMs = Date.now() - coldStart;
  try {
    assert.ok(claimMs < coldMs, `claiming the spare (${claimMs} ms) is faster than starting a new agent (${coldMs} ms)`);
    console.log(JSON.stringify({ claimMs, coldMs }));
  } finally {
    await Promise.all([claimed.client.close(), cold.close()]);
  }
});
