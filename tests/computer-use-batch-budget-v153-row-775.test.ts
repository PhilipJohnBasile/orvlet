import assert from "node:assert/strict";
import { test } from "node:test";
import {
  COMPUTER_USE_BATCH_MAX_TIMEOUT_MS,
  estimateComputerUseBatchTimeoutMs,
} from "../packages/shared/src/computerUseBatchBudget.ts";

test("Computer Use batch estimates account for waits, text and sequential helper pauses", () => {
  assert.equal(
    estimateComputerUseBatchTimeoutMs([
      { method: "wait", seconds: 10 },
      { method: "typeText", text: "four" },
      { method: "click", x: 10, y: 20 },
    ]),
    41_280,
  );
});

test("Computer Use batch estimates stay deterministic without waiting in real time", () => {
  const twentyLongWaits = Array.from({ length: 20 }, () => ({ method: "wait" as const, seconds: 10 }));
  const twentyZeroWaits = Array.from({ length: 20 }, () => ({ method: "wait" as const, seconds: 0 }));

  assert.equal(estimateComputerUseBatchTimeoutMs(twentyLongWaits), 221_520);
  assert.ok(estimateComputerUseBatchTimeoutMs(twentyLongWaits) <= COMPUTER_USE_BATCH_MAX_TIMEOUT_MS);
  assert.equal(estimateComputerUseBatchTimeoutMs(twentyZeroWaits), 21_520);
});
