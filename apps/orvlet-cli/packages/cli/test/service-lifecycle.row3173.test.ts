// Manager fixtures use only a disposable HOME, label and executable; no host units are touched.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { runServiceCommand } from "../src/serve/service-command.ts";

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const home = await mkdtemp(join(tmpdir(), "row3173-manager-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, "bin");
  await mkdir(bin);
  const record = join(home, "commands");
  const state = join(home, "state");
  await writeFile(state, "running");
  for (const command of ["launchctl", "systemctl", "loginctl"]) {
    await writeFile(join(bin, command), `#!/bin/sh
printf '%s\\n' "$*" >> '${record}'
state=$(/bin/cat '${state}')
case "$*" in
  *show-user*) echo "Linger=no";;
  *print*|*show*)
    if [ "$state" = unknown ]; then echo 'manager unavailable' >&2; exit 1; fi
    printf 'state = running\\npid = 123\\nLoadState=loaded\\nActiveState=active\\nMainPID=123\\n';;
  *bootout*|*disable*) [ "$state" = refuse ] && exit 1;;
  *daemon-reload*) [ "$state" = reload-fail ] && exit 1;;
esac
exit 0
`, { mode: 0o700 });
  }
  let output = "";
  const sink = new Writable({ write(chunk, _encoding, done) { output += chunk.toString(); done(); } });
  const env = { USER: "row3173-fixture", HOME: home, PATH: `${bin}:/usr/bin:/bin`, ORVLET_SERVICE_LABEL: "com.orvlet.row3173.fixture", ORVLET_SERVICE_UNIT_DIR: join(home, "units") };
  const call = (argv: string[], platform: NodeJS.Platform, cwd = home) => runServiceCommand({ argv, env, cwd: () => cwd, version: "fixture", stdout: sink, stderr: sink }, platform);
  await mkdir(env.ORVLET_SERVICE_UNIT_DIR);
  const unit = join(env.ORVLET_SERVICE_UNIT_DIR, "orvlet-row3173.fixture.service");
  await writeFile(unit, "owned unit");
  return { home, state, record, unit, call, output: () => output };
}

test("Linux restart reloads the changed unit first; failed reload stops restart", async t => {
  const f = await fixture(t);
  assert.equal(await f.call(["restart"], "linux"), 0);
  assert.deepEqual((await readFile(f.record, "utf8")).trim().split("\n"), ["--user daemon-reload", "--user restart orvlet-row3173.fixture.service"]);
  await writeFile(f.record, "");
  await writeFile(f.state, "reload-fail");
  assert.equal(await f.call(["restart"], "linux"), 1);
  assert.equal((await readFile(f.record, "utf8")).trim(), "--user daemon-reload");
});

test("uninstall preserves unit and data on refused stop or unknown manager state", async t => {
  const f = await fixture(t);
  const marker = join(f.home, "tasks-and-settings");
  await writeFile(marker, "retain");
  for (const state of ["refuse", "unknown"]) {
    await writeFile(f.state, state);
    assert.equal(await f.call(["uninstall"], "linux"), 1);
    assert.equal(await readFile(f.unit, "utf8"), "owned unit");
    assert.equal(await readFile(marker, "utf8"), "retain");
  }
  await writeFile(f.state, "running");
  assert.equal(await f.call(["uninstall"], "linux"), 0);
  assert.equal(await readFile(marker, "utf8"), "retain");
});

test("invalid service labels cannot select another path or manager unit", async t => {
  const f = await fixture(t);
  const sink = new Writable({ write(_c, _e, done) { done(); } });
  await assert.rejects(runServiceCommand({ argv: ["uninstall"], env: { HOME: f.home, ORVLET_SERVICE_LABEL: "../other" }, cwd: () => f.home, version: "fixture", stdout: sink, stderr: sink }), /Invalid service label/u);
});

test("Linux status reports disabled linger and prints recovery without enabling it", async t => {
  const f = await fixture(t);
  assert.equal(await f.call(["status"], "linux"), 3);
  assert.match(f.output(), /Problem: linger-disabled/u);
  assert.match(f.output(), /Recovery: loginctl enable-linger row3173-fixture/u);
  assert.doesNotMatch(await readFile(f.record, "utf8"), /enable-linger/u);
});


test("installation persists relative and default workspaces from the command context", async t => {
  const f = await fixture(t);
  const installCwd = join(f.home, "selected-project");
  await mkdir(installCwd);
  for (const args of [["--workspace", ".", "--workspace", "../other-project"], []]) {
    assert.equal(await f.call(["install", ...args], "linux", installCwd), 0);
    const line = (await readFile(f.unit, "utf8")).split("\n").find(value => value.startsWith("ExecStart="))!;
    const argv = [...line.slice(10).matchAll(/"(?:[^"\\]|\\.)*"/g)].map(match => JSON.parse(match[0]) as string);
    const selected = argv.flatMap((value, index) => value === "--workspace" ? [argv[index + 1]] : []);
    assert.deepEqual(selected, args.length ? [installCwd, join(f.home, "other-project")] : [installCwd]);
  }
});
