// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/extension-test-command-row1643.test.ts
// `orvlet extension test` (specs/extension-test-harness.md, row 1643): output and exit codes with
// the real harness on a temporary extension folder.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { runExtensionCommand } from "../src/extension-test-command.ts";

function capture() {
  let value = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      value += chunk.toString();
      callback();
    },
  });
  return { stream, text: () => value };
}

async function run(args: string[], cwd: string) {
  const stdout = capture();
  const stderr = capture();
  const code = await runExtensionCommand(
    { argv: ["extension", ...args], stdout: stdout.stream, stderr: stderr.stream, stdin: new PassThrough() } as never,
    args,
    { cwd: () => cwd, loadBootstrapModule: () => import("../../bootstrap/src/extensions/test-harness.ts") } as never,
  );
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

test("passing and failing runs, JSON output and usage errors", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-ext-cli-")));
  try {
    const folder = join(root, "guard");
    await mkdir(join(folder, "tests"), { recursive: true });
    await writeFile(
      join(folder, "index.ts"),
      'export default (o: any) => o.on("tool_call", (e: any) => (e.tool_name === "Bash" ? { block: "no shell" } : undefined));',
    );
    await writeFile(
      join(folder, "tests", "guard.test.json"),
      JSON.stringify({ cases: [{ name: "blocks Bash", event: "tool_call", payload: { tool_name: "Bash", tool_input: {} }, expect: { block: "no shell" } }] }),
    );
    let result = await run(["test", "guard"], root);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /PASS {2}tests\/guard\.test\.json › blocks Bash/u);
    assert.match(result.stdout, /1 passed, 0 failed/u);

    result = await run(["test", folder, "--json"], root);
    assert.equal(result.code, 0);
    assert.equal(JSON.parse(result.stdout).passed, 1);

    await writeFile(
      join(folder, "tests", "guard.test.json"),
      JSON.stringify({ cases: [{ name: "lets Read through", event: "tool_call", payload: { tool_name: "Bash" }, expect: { none: true } }] }),
    );
    result = await run(["test", "guard"], root);
    assert.equal(result.code, 1);
    assert.match(result.stdout, /FAIL {2}tests\/guard\.test\.json › lets Read through/u);

    assert.equal((await run(["test"], root)).code, 2);
    assert.equal((await run(["run", "guard"], root)).code, 2);
    assert.equal((await run(["test", "missing-folder"], root)).code, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
