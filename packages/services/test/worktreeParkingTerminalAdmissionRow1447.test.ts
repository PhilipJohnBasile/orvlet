import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { probeTerminalHostForAdmission, terminalSessionsForAdmission } from "../src/terminal/terminalHost/terminalHostClient.js";
import { terminalHostPaths } from "../src/terminal/terminalHost/terminalHostProtocol.js";
import { createTerminalService } from "../src/terminal/terminalService.js";
import type { ISettingService } from "../src/setting/setting.js";

test("strict terminal admission validates session replies before counting exited work", () => {
  const session = { id: "terminal", workspaceKey: "/checkout", cwd: "/checkout", shell: "/bin/zsh", createdAt: 1, attached: false, exited: null };
  assert.deepEqual(terminalSessionsForAdmission({ t: "sessions", rid: 1, sessions: [session] }), [session]);
  assert.equal(terminalSessionsForAdmission({ t: "sessions", rid: 1, sessions: [{ ...session, exited: { code: 0 } }] }).length, 1);
  for (const sessions of [null, {}, [{ ...session, exited: "unknown" }], [{ ...session, exited: {} }], [{ ...session, attached: "false" }]]) {
    assert.throws(() => terminalSessionsForAdmission({ t: "sessions", rid: 1, sessions }));
  }
  assert.throws(() => terminalSessionsForAdmission({ t: "error", rid: 1 }));
});

test("strict terminal admission establishes absent artifacts and propagates unknown probe failures", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-parking-terminal-"));
  await chmod(dir, 0o700);
  try {
    assert.deepEqual(await probeTerminalHostForAdmission(join(dir, "absent")), { kind: "none" });
    assert.deepEqual(await probeTerminalHostForAdmission(dir), { kind: "none" });
    const paths = terminalHostPaths(dir);
    // A partial/live host identity without readable authentication is unknown, never zero work.
    await writeFile(paths.pid, "999999", { mode: 0o600 });
    await assert.rejects(probeTerminalHostForAdmission(dir));
    const terminal = createTerminalService({ settingService: { get: async () => ({}) } as unknown as ISettingService, persistentHost: { dir, launcher: { command: process.execPath, args: [] } } });
    await assert.rejects(terminal.getBackgroundTerminalStatus({ strict: true }));
    // Existing settings status semantics remain unchanged by the opt-in strict read.
    assert.deepEqual(await terminal.getBackgroundTerminalStatus(), { supported: true, running: 0 });
    await rm(paths.pid); await mkdir(paths.token);
    await assert.rejects(terminal.getBackgroundTerminalStatus({ strict: true }));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
