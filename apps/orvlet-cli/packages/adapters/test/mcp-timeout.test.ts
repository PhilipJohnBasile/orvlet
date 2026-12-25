// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/mcp-timeout.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { McpTimeoutError, waitWithinMcpDeadline, withTimeout } from "../src/mcp/timeout.ts";

/** Runs `body` and reports rejections nobody handled while it and a later tick ran. */
async function unhandledRejectionsDuring(body: () => Promise<void>): Promise<unknown[]> {
  const seen: unknown[] = [];
  const onUnhandled = (reason: unknown) => seen.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    await body();
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  return seen;
}

function rejectLater(message: string): Promise<never> {
  return new Promise((_, reject) => setTimeout(() => reject(new Error(message)), 5));
}

test("an already cancelled wait still observes the operation it abandons", async () => {
  const controller = new AbortController();
  controller.abort(new Error("stopped"));
  const unhandled = await unhandledRejectionsDuring(async () => {
    await assert.rejects(withTimeout(rejectLater("server closed"), 1_000, "timed out", controller.signal), /stopped/);
  });
  assert.deepEqual(unhandled, []);
});

test("an expired deadline still observes the operation it abandons", async () => {
  const unhandled = await unhandledRejectionsDuring(async () => {
    await assert.rejects(
      async () =>
        waitWithinMcpDeadline(rejectLater("reconnect failed"), { expiresAt: Date.now() - 1, timeoutMs: 1 }, "late"),
      McpTimeoutError,
    );
  });
  assert.deepEqual(unhandled, []);
});
