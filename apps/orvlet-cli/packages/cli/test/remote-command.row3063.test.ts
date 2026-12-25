// Row 3063: `orvlet remote pair --scope ...` sends exactly the chosen scopes to the running app, refuses unknown names and says
// when the default (every permission) includes access management.
import assert from "node:assert/strict";
import test from "node:test";
import { PassThrough } from "node:stream";
import { extractScopes, runRemoteCommand } from "../src/remote-command.ts";

function run(argv: string[], answer: unknown) {
  const out = new PassThrough();
  const err = new PassThrough();
  const text = (stream: PassThrough) => { const chunks: Buffer[] = []; stream.on("data", (c: Buffer) => chunks.push(c)); return () => Buffer.concat(chunks).toString("utf8"); };
  const stdout = text(out);
  const stderr = text(err);
  const calls: Array<{ method: string; params: unknown }> = [];
  const context = {
    argv, stdout: out, stderr: err, env: { ORVLET_MCP_BRIDGE_FILE: "/nonexistent" }, version: "test",
    call: (async (method: string, params: unknown) => { calls.push({ method, params }); if (answer instanceof Error) throw answer; return answer; }) as never,
  };
  return { context, calls, stdout, stderr };
}

test("row 3063: repeated --scope values are sent and replace the default grant", async () => {
  const answer = { code: "ABCD1234", expiresAt: 1, scopes: ["orchestration:read", "terminal:read"], includesAccessManagement: false };
  const r = run(["pair", "--scope", "orchestration:read", "--scope=terminal:read", "--scope", "terminal:read"], answer);
  assert.equal(await runRemoteCommand(r.context), 0);
  assert.deepEqual(r.calls, [{ method: "remote.pair", params: { scopes: ["orchestration:read", "terminal:read"] } }]);
  assert.match(r.stdout(), /Pairing code: ABCD1234/u);
  assert.doesNotMatch(r.stdout(), /access management/u);
});

test("row 3063: no --scope grants everything and the command says that includes access management", async () => {
  const r = run(["pair"], { code: "ZZZZ", expiresAt: 1, scopes: ["access:read", "access:write"], includesAccessManagement: true });
  assert.equal(await runRemoteCommand(r.context), 0);
  assert.deepEqual(r.calls[0]!.params, {});
  assert.match(r.stdout(), /includes access management/u);
});

test("row 3063: an unknown permission or a missing value is refused before anything is sent", async () => {
  const unknown = run(["pair", "--scope", "root:everything"], {});
  assert.equal(await runRemoteCommand(unknown.context), 1);
  assert.equal(unknown.calls.length, 0);
  assert.match(unknown.stderr(), /Unknown permission: root:everything/u);
  assert.equal(extractScopes(["pair", "--scope"]).error, "--scope needs a permission name.");
});

test("row 3063: an app that refuses (remote control off) is reported", async () => {
  const r = run(["pair"], new Error("Turn on remote control first."));
  assert.equal(await runRemoteCommand(r.context), 1);
  assert.match(r.stderr(), /Turn on remote control first/u);
});
