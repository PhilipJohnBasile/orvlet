// Run with: pnpm exec tsx --test packages/services/src/terminal/terminalEnv.row2206.test.ts
// Row 2206 — a new terminal shell gets the account's identity (USER/LOGNAME from the uid, not
// the launcher's env), and launcher variables (TMUX, ITERM_*, VSCODE_*, FORCE_COLOR,
// CLICOLOR_FORCE) are removed. Proven through resolveTerminalEnv and a real /bin/sh child.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";
import test from "node:test";
import { resolveTerminalEnv } from "./terminalService.js";

const account = userInfo().username;

test("USER and LOGNAME are the account name for the uid, not inherited values", { skip: process.platform === "win32" }, () => {
  const env = resolveTerminalEnv({ USER: "stale-user", LOGNAME: "stale-logname", HOME: "/home/x" });
  assert.equal(env.USER, account);
  assert.equal(env.LOGNAME, account);
  assert.equal(env.HOME, "/home/x");
});

test("missing USER and LOGNAME are filled in", { skip: process.platform === "win32" }, () => {
  const env = resolveTerminalEnv({});
  assert.equal(env.USER, account);
  assert.equal(env.LOGNAME, account);
});

test("launcher variables are removed and everything else is kept", () => {
  const env = resolveTerminalEnv({
    TMUX: "/tmp/tmux-501/default,123,0",
    ITERM_SESSION_ID: "w0t0p0",
    ITERM_PROFILE: "Default",
    VSCODE_GIT_ASKPASS_MAIN: "/Applications/Code.app/x",
    FORCE_COLOR: "1",
    CLICOLOR_FORCE: "1",
    CLICOLOR: "1",
    TERM_PROGRAM: "iTerm.app",
    PATH: "/usr/bin",
  });
  assert.equal(env.TMUX, undefined);
  assert.equal(env.ITERM_SESSION_ID, undefined);
  assert.equal(env.ITERM_PROFILE, undefined);
  assert.equal(env.VSCODE_GIT_ASKPASS_MAIN, undefined);
  assert.equal(env.FORCE_COLOR, undefined);
  assert.equal(env.CLICOLOR_FORCE, undefined);
  // Near-misses that describe output preferences, not a launcher, survive.
  assert.equal(env.CLICOLOR, "1");
  assert.equal(env.TERM_PROGRAM, "iTerm.app");
  assert.equal(env.PATH?.includes("/usr/bin"), true);
});

test("a real shell started with the resolved env reports the account identity", { skip: process.platform === "win32" }, () => {
  const env = resolveTerminalEnv({
    ...process.env,
    USER: "someone-else",
    LOGNAME: "someone-else",
    TMUX: "/tmp/tmux-501/default,123,0",
  });
  const out = execFileSync("/bin/sh", ["-c", 'printf "%s|%s|%s" "$USER" "$LOGNAME" "${TMUX-absent}"'], {
    env,
    encoding: "utf8",
  });
  assert.equal(out, `${account}|${account}|absent`);
});
