// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/clear-context-command.test.ts

import assert from "node:assert/strict";
import test from "node:test";
import { parseCompactCommand, parseCompactMode } from "../src/runtime/helpers/commands.js";

test("parseCompactCommand and parseCompactMode recognize /clear and /compact --mode=clear", () => {
  assert.equal(parseCompactCommand("/clear"), undefined);
  assert.equal(parseCompactMode("/clear"), "clear");

  assert.equal(parseCompactCommand("/compact --mode=clear"), undefined);
  assert.equal(parseCompactMode("/compact --mode=clear"), "clear");

  assert.equal(parseCompactCommand("/compact"), undefined);
  assert.equal(parseCompactMode("/compact"), "summarize");

  assert.equal(parseCompactCommand("/compact keep API details"), "keep API details");
  assert.equal(parseCompactMode("/compact keep API details"), "summarize");

  assert.equal(parseCompactCommand("/clear extra"), null);
  assert.equal(parseCompactCommand("normal message"), null);
});
