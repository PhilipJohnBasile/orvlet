// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startEngine } from "../scripts/lib/engine-process.mjs";
test("authenticated lookaside preparation is routed and validates before loading a model", async (t) => {
  const binary = resolve(process.env.ORVLET_LOOKASIDE_PREP_TEST_BINARY ?? "packages/desktop/native/orvlet-engine/.build/release/orvlet-engine");
  if (!existsSync(binary)) { t.skip(`built orvlet-engine binary not found at ${binary}`); return; }
  const scratch = await mkdtemp(join(tmpdir(), "lookaside-prep-route-"));
  const engine = await startEngine({ binary, libraryFolders: [], stateDirectory: scratch });
  try {
    const response = await fetch(`${engine.endpoint}/v1/lookaside/prepare`, { method: "POST", headers: { authorization: `Bearer ${engine.token}`, "content-type": "application/json" }, body: JSON.stringify({ messages: [], approved_text: [] }) });
    assert.equal(response.status, 400, `Registered preparation must reject the invalid chat body before model admission: ${await response.text()}`);
    const unauthorized = await fetch(`${engine.endpoint}/v1/lookaside/prepare`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [], approved_text: [] }) });
    assert.equal(unauthorized.status, 401, "Preparation must retain ordinary Engine authentication");
  } finally { await engine.stop(); await rm(scratch, { recursive: true, force: true }); }
});
