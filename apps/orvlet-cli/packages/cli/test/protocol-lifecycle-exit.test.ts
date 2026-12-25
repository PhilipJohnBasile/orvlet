import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createProtocolProcessLifecycle } from "../src/protocol-lifecycle.ts";

for (const [name, first, completion, expected] of [
  ["EOF followed by refused command exits nonzero", 0, 1, 1],
  ["EOF followed by accepted command remains successful", 0, 0, 0],
  ["earlier signal exit survives later success", 143, 0, 143],
  ["earlier failure wins over later failure", 2, 1, 2],
] as const) {
  test(name, async () => {
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    const before = new Map(signals.map((signal) => [signal, process.listeners(signal)]));
    const source = new PassThrough(),
      output = new PassThrough(),
      stderr = new PassThrough();
    const exits: number[] = [];
    const lifecycle = createProtocolProcessLifecycle({
      input: source,
      output,
      stderr,
      timeoutMs: 1_000,
      exitProcess: (code) => {
        exits.push(code);
      },
    });
    try {
      if (first === 0) {
        source.end();
        await new Promise<void>((resolve) => setImmediate(resolve));
      } else lifecycle.requestShutdown(new Error("fixture shutdown"), first);
      const deadline = lifecycle.deadlineAt;
      assert.ok(deadline);
      await lifecycle.complete(completion);
      await lifecycle.complete(9);
      assert.equal(
        lifecycle.deadlineAt,
        deadline,
        "completion never extends the original deadline",
      );
      assert.deepEqual(exits, [expected], "one exit owner, one completion");
      assert.equal(lifecycle.signal.aborted, true);
    } finally {
      source.destroy();
      output.destroy();
      stderr.destroy();
      lifecycle.input.destroy();
      for (const signal of signals)
        for (const listener of process.listeners(signal)) {
          if (!before.get(signal)!.includes(listener)) process.removeListener(signal, listener);
        }
    }
  });
}
