// Host command output parsing (specs/ssh-remote-workspaces.md, row 1931).
import assert from "node:assert/strict";
import test from "node:test";
import { parseSshHostCommandOutput, validateSshHostCommand } from "../src/index.js";

test("the first non-empty line names [user@]host[:port]", () => {
  assert.deepEqual(parseSshHostCommandOutput("\n  me@build-7.example.com:2222 \nignored\n", ""), { ok: true, host: "build-7.example.com", port: 2222, username: "me" });
  assert.deepEqual(parseSshHostCommandOutput("10.0.0.5\n", "fallback"), { ok: true, host: "10.0.0.5", username: "fallback" });
  assert.deepEqual(parseSshHostCommandOutput("ssh://u@h.example\r\n", ""), { ok: true, host: "h.example", username: "u" });
  assert.deepEqual(parseSshHostCommandOutput("u@[::1]:2200", ""), { ok: true, host: "::1", port: 2200, username: "u" });
  const winner = parseSshHostCommandOutput("script@h.example", "form");
  assert.equal(winner.ok && winner.username, "script");
});

test("empty, list, option-like, spaced or userless output is refused", () => {
  const bad = (text: string, user = "") => {
    const result = parseSshHostCommandOutput(text, user);
    assert.equal(result.ok, false, text);
    return result.ok ? "" : result.error;
  };
  assert.match(bad(""), /no host/u);
  assert.match(bad("  \n\n"), /no host/u);
  assert.match(bad("a@h1,b@h2"), /not a list/u);
  assert.match(bad("u@-oProxyCommand=x"), /not a valid SSH host/u);
  assert.match(bad("u@host name"), /invalid host/u);
  assert.match(bad("u@h:99999"), /port/u);
  assert.match(bad("host-only"), /needs a user name/u);
});

test("the command line must be a non-empty string within the limit", () => {
  assert.deepEqual(validateSshHostCommand("  echo hi "), { ok: true, command: "echo hi" });
  for (const bad of ["", "   ", 5, undefined, "x".repeat(1025), "a\0b"]) assert.equal(validateSshHostCommand(bad).ok, false, String(bad));
});
