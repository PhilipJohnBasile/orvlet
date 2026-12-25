// Run with: pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/serviceLoggerWithoutProcess.test.ts
// Service modules reach the sandboxed renderer through the package index, where there is no
// `process`; creating and using a module-level logger there must not throw (the production
// renderer stopped at startup with "process is not defined").
import assert from "node:assert/strict";
import test from "node:test";
import { createServiceLogger } from "../src/logger/serviceLogger.js";

function withoutProcess<T>(run: () => T): T {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "process");
  Object.defineProperty(globalThis, "process", { value: undefined, configurable: true, writable: true });
  try {
    return run();
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "process", descriptor);
  }
}

test("a service logger works where process does not exist", () => {
  const lines: unknown[][] = [];
  const sink = { log: (...args: unknown[]) => lines.push(args), warn: () => {}, error: () => {} };
  withoutProcess(() => {
    const logger = createServiceLogger("renderer-module", { sink });
    logger.info(undefined, "hello");
    logger.debug(undefined, "not shown in production");
  });
  assert.equal(lines.length, 1);
  assert.equal(lines[0]![1], "hello");
});
