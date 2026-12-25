import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { run } from "../src/run.js";

for (const runtime of ["development", "production"]) {
  for (const entry of ["agent-server", "app-server"]) {
    test(`${entry} ignores ambient dotenv in ${runtime} and preserves explicit input`, async () => {
      let loads = 0;
      let starts = 0;
      const stderr = new PassThrough();
      const result = await run(
        { argv: [entry, "--stdio"], stdin: new PassThrough(), stdout: new PassThrough(), stderr } as never,
        {
          env: { ORVLET_RUNTIME_ENV: runtime, EXPLICIT_FIXTURE: "provided" },
          cwd: () => "/fictional/untrusted-workspace",
          loadDotenv: () => { loads++; return { loaded: false, keys: [] }; },
          runOrvletProtocolAgent: async (options) => {
            starts++;
            assert.equal(options?.env?.EXPLICIT_FIXTURE, "provided");
          },
        },
      );
      assert.equal(result, 0, String(stderr.read() ?? ""));
      assert.equal(starts, 1);
      assert.equal(loads, 0);
    });
  }
}
