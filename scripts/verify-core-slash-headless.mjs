// Built CLI, disposable Git workspace, no configured provider or network server.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  createIsolatedHome,
  runCli,
} from "../apps/orvlet-cli/packages/cli/test/headless-harness.ts";
const exec = promisify(execFile);
const fixture = await createIsolatedHome();
const receipt = {
  directory: fixture.home,
  scope: "Built CLI, no provider, disposable Git working tree",
  checks: [],
};
await exec("git", ["init", "-q"], { cwd: fixture.workspace });
await writeFile(join(fixture.workspace, "tracked.txt"), "staged fixture line\n");
await exec("git", ["add", "tracked.txt"], { cwd: fixture.workspace });
await writeFile(join(fixture.workspace, "tracked.txt"), "unstaged fixture line\n");
for (const [command, expected, pattern] of [
  ["/status", 0, /No model request has been made/],
  ["/context", 0, /No model request has been made/],
  ["/diff", 0, /\+unstaged fixture line/],
  ["/diff staged", 0, /\+staged fixture line/],
  ["/mention", 0, /Headless commands cannot open a picker/],
  ["/model", 0, /No selectable models are configured/],
  ["/model nonexistent", 1, /Unable to switch model/],
  ["/new unexpected", 1, /Usage: \/new/],
  ["/new", 0, /Started new session sess_/],
  ["/status unexpected", 1, /Usage: \/status/],
  ["/diff unexpected", 1, /Usage: \/diff/],
  ["/mention unexpected", 1, /Usage: \/mention/],
]) {
  const result = await runCli(["exec", command], { cwd: fixture.workspace, env: fixture.env });
  receipt.checks.push({ command, ...result });
  await writeFile(join(fixture.home, "receipt.json"), JSON.stringify(receipt, null, 2));
  assert.equal(result.code, expected, `${command}: ${result.stderr}\n${result.stdout}`);
  assert.match(result.stdout, pattern);
}
const fresh = await runCli(["-p", "/new", "--output-format", "json"], {
  cwd: fixture.workspace,
  env: fixture.env,
});
assert.equal(fresh.code, 0, fresh.stderr + fresh.stdout);
const created = JSON.parse(fresh.stdout);
assert.ok(created.sessionId);
assert.match(created.response, new RegExp(created.sessionId));
const restored = await runCli(
  ["--resume", created.sessionId, "-p", "/status", "--output-format", "json"],
  { cwd: fixture.workspace, env: fixture.env },
);
assert.equal(restored.code, 0, restored.stderr + restored.stdout);
const loaded = JSON.parse(restored.stdout);
assert.equal(loaded.sessionId, created.sessionId);
assert.match(loaded.response, /No model request has been made/);
for (const args of [["--resume", created.sessionId], ["--continue"]]) {
  const refused = await runCli([...args, "-p", "/new"], {
    cwd: fixture.workspace,
    env: fixture.env,
  });
  assert.equal(refused.code, 1, refused.stdout + refused.stderr);
  assert.match(refused.stderr, /omit --resume and --continue/);
  receipt.checks.push({ command: `${args.join(" ")} -p /new`, ...refused });
}
receipt.checks.push({ command: "-p /new --output-format json", ...fresh });
receipt.checks.push({ command: "reload persisted new ID with /status", ...restored });
await writeFile(join(fixture.home, "receipt.json"), JSON.stringify(receipt, null, 2));
console.log(
  JSON.stringify({ receipt: join(fixture.home, "receipt.json"), checks: receipt.checks.length }),
);
