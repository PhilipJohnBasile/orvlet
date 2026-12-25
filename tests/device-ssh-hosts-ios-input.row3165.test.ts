// Run with: pnpm exec tsx --test tests/device-ssh-hosts-ios-input.row3165.test.ts
// Row 3165 (specs/device-ssh-hosts.md): remote macOS iOS Simulator optional `idb` input forwarding,
// Darwin Test connection `idb` tool detection without installing, strict coordinate/UDID validation,
// and clean view-only fallback when `idb` is absent.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createDeviceHosts,
  remoteDeviceId,
  type SshRunner,
} from "../packages/desktop/src/main/mobileDevices/deviceSshHosts.ts";
import { iosIdbInputShellArgs } from "../packages/shared/src/mobile-device-screen.ts";

const UDID = "6667E08C-60D0-45A2-9EBF-C5A1D11C465A";
const ok = (stdout: string): Awaited<ReturnType<SshRunner>> => ({
  exitCode: 0,
  stdout: Buffer.from(stdout),
  stderr: "",
  timedOut: false,
});

async function makeHosts(t: { after(fn: () => void | Promise<void>): void }, run: SshRunner) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-3165-ios-input-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hosts = createDeviceHosts({
    filePath: join(dir, "device-hosts.json"),
    knownHostsPath: join(dir, "known_hosts"),
    run,
    scanKey: async () => null,
    trustKey: async () => {},
  });
  const added = await hosts.add({ alias: "mac-studio.local" });
  assert.ok(added.ok);
  return { hosts, hostId: added.host.id };
}

test("3165: iosIdbInputShellArgs builds bounded idb commands and rejects injected inputs", () => {
  assert.deepEqual(iosIdbInputShellArgs(UDID.toLowerCase(), { kind: "tap", x: 120, y: 340 }), [
    "ui",
    "tap",
    "--udid",
    UDID,
    "120",
    "340",
  ]);
  assert.deepEqual(
    iosIdbInputShellArgs(UDID, { kind: "swipe", x: 10, y: 20, toX: 100, toY: 200, durationMs: 250 }),
    ["ui", "swipe", "--udid", UDID, "--duration", "0.250", "10", "20", "100", "200"],
  );
  assert.deepEqual(iosIdbInputShellArgs(UDID, { kind: "key", key: "home" }), ["ui", "button", "--udid", UDID, "HOME"]);
  assert.equal(iosIdbInputShellArgs(UDID, { kind: "key", key: "back" }), null);
  assert.throws(() => iosIdbInputShellArgs("not-a-udid; rm -rf /", { kind: "tap", x: 1, y: 2 }));
  assert.throws(() => iosIdbInputShellArgs(UDID, { kind: "tap", x: -1, y: 2 }));
  assert.throws(() => iosIdbInputShellArgs(UDID, { kind: "tap", x: "1; id" as never, y: 2 }));
});

test("3165: Darwin Test connection reports optional idb without installing anything", async (t) => {
  const seen: string[] = [];
  const { hosts, hostId } = await makeHosts(t, async (args) => {
    const remote = args.at(-1)!;
    seen.push(remote);
    if (remote === "uname -s") return ok("Darwin\n");
    return ok("node=v22.5.0\nsimctl=ok\nidb=ok\nadb=ok\n");
  });
  const tested = await hosts.test(hostId);
  assert.ok(tested.ok);
  const idbLine = tested.lines.find((line) => line.name === "idb (iOS Simulator input)");
  assert.deepEqual(idbLine, { name: "idb (iOS Simulator input)", ok: true, detail: "found" });
  assert.ok(seen.every((cmd) => !/\b(brew|pip|npm|curl|install)\b/iu.test(cmd)));
});

test("3165: remote macOS iOS input forwards tap/swipe/home when idb exists and falls back to view_only when absent", async (t) => {
  let hasIdb = true;
  let idbFails = false;
  const commands: string[] = [];
  const { hosts, hostId } = await makeHosts(t, async (args) => {
    const remote = args.at(-1)!;
    commands.push(remote);
    if (!hasIdb) return ok("__ORVLET_NO_IDB__\n");
    if (idbFails) return { exitCode: 1, stdout: Buffer.alloc(0), stderr: "idb companion unavailable", timedOut: false };
    return ok("__ORVLET_IDB_OK__\n");
  });
  const iosId = remoteDeviceId(hostId, "ios", UDID);

  assert.deepEqual(await hosts.input(iosId, { kind: "tap", x: 50, y: 90 }), { ok: true });
  assert.match(commands.at(-1)!, new RegExp(`idb ui tap --udid ${UDID} 50 90`, "u"));

  assert.deepEqual(
    await hosts.input(iosId, { kind: "swipe", x: 10, y: 200, toX: 10, toY: 50, durationMs: 400 }),
    { ok: true },
  );
  assert.match(commands.at(-1)!, new RegExp(`idb ui swipe --udid ${UDID} --duration 0\\.400 10 200 10 50`, "u"));

  assert.deepEqual(await hosts.input(iosId, { kind: "key", key: "home" }), { ok: true });
  assert.match(commands.at(-1)!, new RegExp(`idb ui button --udid ${UDID} HOME`, "u"));

  const unsupportedKey = await hosts.input(iosId, { kind: "key", key: "back" });
  assert.equal(unsupportedKey.ok, false);
  if (!unsupportedKey.ok) assert.equal(unsupportedKey.code, "view_only");

  // Injected input or invalid UDID fails closed before reaching SSH.
  const countBefore = commands.length;
  assert.equal((await hosts.input(iosId, { kind: "tap", x: 999999, y: 1 })).ok, false);
  assert.equal((await hosts.input(remoteDeviceId(hostId, "ios", "bad;id"), { kind: "tap", x: 1, y: 2 })).ok, false);
  assert.equal(commands.length, countBefore);

  // Absent idb cleanly falls back to view_only.
  hasIdb = false;
  assert.deepEqual(await hosts.input(iosId, { kind: "tap", x: 1, y: 2 }), {
    ok: false,
    code: "view_only",
    message: "An iOS Simulator on another machine is view only: simctl has no input command.",
  });

  // Failing idb reports input_failed.
  hasIdb = true;
  idbFails = true;
  const failed = await hosts.input(iosId, { kind: "tap", x: 1, y: 2 });
  assert.equal(failed.ok, false);
  if (!failed.ok) assert.equal(failed.code, "input_failed");
});
