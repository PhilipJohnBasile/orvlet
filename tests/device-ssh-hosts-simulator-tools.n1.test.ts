// Run with: pnpm exec tsx --test tests/device-ssh-hosts-simulator-tools.n1.test.ts
// Lane n1-phone-sim: SSH device hosts (3165) with a fake ssh, and the simulator Tools drawer (3166) with a fake simctl port.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDeviceHosts, parseRemoteDeviceId, remoteDeviceId, validateHostInput, type SshRunner } from "../packages/desktop/src/main/mobileDevices/deviceSshHosts.ts";
import { runDeviceHostsCommand } from "../packages/desktop/src/main/mobileDevices/deviceHostsCommand.ts";
import { withDeviceHosts } from "../packages/desktop/src/main/mobileDevices/mobileDeviceHostScreens.ts";
import { createSimulatorControls, type SimulatorControlPort } from "../packages/desktop/src/main/mobileDevices/simulatorControls.ts";
import { parseAppearance, parseListApps, parseTextSize, permissionsFromRows } from "../packages/shared/src/simulator-tools.ts";
import { validateSimulatorControlRequest } from "../packages/shared/src/simulator-controls.ts";

const UDID = "6667E08C-60D0-45A2-9EBF-C5A1D11C465A";

test("3165: host input is validated and cannot become an ssh option", () => {
  for (const alias of ["-oProxyCommand=touch /tmp/x", "bad host", "a;b", "", "x".repeat(300), "$(id)"]) assert.equal(validateHostInput({ alias }).ok, false, alias);
  assert.equal(validateHostInput({ alias: "mac-mini.local", port: 70000 }).ok, false);
  assert.equal(validateHostInput({ alias: "mac-mini.local", identityFile: "relative/key" }).ok, false);
  assert.equal(validateHostInput({ alias: "mac-mini.local", identityFile: "/home/u/../etc/key" }).ok, false);
  assert.equal(validateHostInput({ alias: "mac-mini.local", user: "-x" }).ok, false);
  const good = validateHostInput({ alias: "mac-mini.local", user: "dev", port: "2222", identityFile: "/Users/dev/.ssh/id_ed25519" });
  assert.ok(good.ok && good.host.port === 2222 && good.host.user === "dev");
});

async function hostsWith(t: { after(fn: () => void | Promise<void>): void }, run: SshRunner, trusted: Array<{ alias: string; keyType: string }> = []) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-n1-hosts-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hosts = createDeviceHosts({
    filePath: join(dir, "device-hosts.json"),
    knownHostsPath: join(dir, "known_hosts"),
    run,
    scanKey: async () => ({ keyType: "ssh-ed25519", keyBase64: "AAAAC3NzaC1lZDI1NTE5AAAAIFake", fingerprint: "SHA256:fake" }),
    trustKey: async (host, key) => void trusted.push({ alias: host.alias, keyType: key.keyType }),
  });
  return { hosts, dir };
}

const ok = (stdout: string): Awaited<ReturnType<SshRunner>> => ({ exitCode: 0, stdout: Buffer.from(stdout), stderr: "", timedOut: false });

test("3165: ssh runs batch-mode with strict host keys against Orvlet's store, and the alias follows `--`", async (t) => {
  const seen: string[][] = [];
  const { hosts } = await hostsWith(t, async (args) => {
    seen.push(args);
    return ok("Darwin\n");
  });
  const added = await hosts.add({ alias: "mac-mini.local", user: "dev", port: 2222, identityFile: "/Users/dev/.ssh/id" });
  assert.ok(added.ok);
  await hosts.test(added.host.id);
  const args = seen[0]!;
  assert.ok(args.includes("BatchMode=yes") && args.includes("StrictHostKeyChecking=yes"));
  assert.ok(args.some((arg) => arg.startsWith("UserKnownHostsFile=") && arg.includes("known_hosts")));
  assert.deepEqual(args.slice(args.indexOf("--") + 1), ["mac-mini.local", "uname -s"], "nothing but the alias and the fixed command follows the separator");
  assert.ok(args.includes("-i") && args.includes("IdentitiesOnly=yes") && args.includes("-l"));
  assert.equal((await hosts.add({ alias: "mac-mini.local", user: "dev", port: 2222 })).ok, false, "a duplicate is refused");
});

test("3165: Test connection reports tools without installing, an unknown key as a fingerprint to trust, and a password login plainly", async (t) => {
  const trusted: Array<{ alias: string; keyType: string }> = [];
  let mode: "ok" | "unknown" | "password" = "ok";
  const commands: string[] = [];
  const { hosts } = await hostsWith(
    t,
    async (args) => {
      const remote = args.at(-1)!;
      commands.push(remote);
      if (mode === "unknown") return { exitCode: 255, stdout: Buffer.alloc(0), stderr: "Host key verification failed.", timedOut: false };
      if (mode === "password") return { exitCode: 255, stdout: Buffer.alloc(0), stderr: "dev@h: Permission denied (publickey,password).", timedOut: false };
      if (remote === "uname -s") return ok("Linux\n");
      return ok("node=v22.1.0\nadb=ok\nemulator=ok\n");
    },
    trusted,
  );
  const added = await hosts.add({ alias: "linux-box" });
  assert.ok(added.ok);
  const good = await hosts.test(added.host.id);
  assert.ok(good.ok);
  assert.deepEqual(good.lines.map((line) => [line.name, line.ok]), [["SSH", true], ["Platform", true], ["Node", true], ["simctl (iOS Simulator)", false], ["adb (Android)", true], ["emulator", true]]);
  assert.ok(commands.every((command) => !/(^|[;&|]\s*)(brew|apt|apt-get|npm|pip|curl|wget|sudo)\s/iu.test(command) && !/\binstall\b/iu.test(command)), "the check installs nothing");
  mode = "unknown";
  const unknown = await hosts.test(added.host.id);
  assert.ok(!unknown.ok && unknown.kind === "unknown-host-key" && unknown.fingerprint === "SHA256:fake");
  assert.deepEqual(trusted, [], "nothing is trusted until the user says so");
  await hosts.trust(added.host.id, { keyType: "ssh-ed25519", keyBase64: "AAAA" });
  assert.deepEqual(trusted, [{ alias: "linux-box", keyType: "ssh-ed25519" }]);
  mode = "password";
  const denied = await hosts.test(added.host.id);
  assert.ok(!denied.ok && denied.kind === "failed" && /never asks for a password/u.test(denied.message));
});

test("3165: devices appear labelled by host, frames and Android input travel over ssh, iOS is view only, and removal closes them", async (t) => {
  const log: string[] = [];
  let hang = false;
  const iosJson = JSON.stringify({ devices: { "com.apple.CoreSimulator.SimRuntime.iOS-27-1": [{ udid: UDID, name: "iPhone Duo", state: "Booted", isAvailable: true }] } });
  const { hosts } = await hostsWith(t, async (args, options) => {
    const remote = args.at(-1)!;
    log.push(remote);
    if (hang) return new Promise((resolve) => options.signal?.addEventListener("abort", () => resolve({ exitCode: null, stdout: Buffer.alloc(0), stderr: "", timedOut: false })));
    if (remote.includes("simctl list devices")) return ok(iosJson);
    if (remote.includes("adb devices")) return ok("List of devices attached\nemulator-5554\tdevice\n");
    return ok("PNGDATA");
  });
  const added = await hosts.add({ alias: "build-mac" });
  assert.ok(added.ok);
  const listed = await hosts.devices();
  assert.deepEqual(listed.devices.map((d) => [d.platform, d.name, d.available]), [["ios", "iPhone Duo · build-mac", true], ["android", "emulator-5554 · build-mac", true]]);
  const iosId = listed.devices[0]!.id;
  const androidId = listed.devices[1]!.id;
  assert.deepEqual(parseRemoteDeviceId(iosId), { hostId: added.host.id, platform: "ios", id: UDID });
  const frame = await hosts.capture(iosId);
  assert.ok(frame.ok && Buffer.from(frame.data, "base64").toString() === "PNGDATA");
  assert.match(log.at(-1)!, new RegExp(`xcrun simctl io '${UDID}' screenshot`, "u"));
  assert.deepEqual(await hosts.input(iosId, { kind: "tap", x: 1, y: 2 }), { ok: false, code: "view_only", message: "An iOS Simulator on another machine is view only: simctl has no input command." });
  assert.deepEqual(await hosts.input(androidId, { kind: "tap", x: 10, y: 20 }), { ok: true });
  assert.match(log.at(-1)!, /adb -s 'emulator-5554' shell input tap 10 20/u);
  assert.equal((await hosts.input(androidId, { kind: "tap", x: "1; rm -rf /" as never, y: 2 })).ok, false, "an injected coordinate is refused");
  assert.equal((await hosts.capture(remoteDeviceId(added.host.id, "ios", "x; id"))).ok, false, "an id that is not a UDID never reaches the shell");
  // The merged screens list local and remote devices and route by id.
  const local = { list: async () => ({ supported: true, devices: [{ platform: "ios" as const, id: UDID, name: "Local", available: true }], notes: [] }), capture: async () => ({ ok: true as const, mimeType: "image/jpeg", data: "bG9jYWw=", capturedAt: 1 }), startStream: async () => ({ ok: false as const, code: "x", message: "x" }), stopStream: async () => {}, sendInput: async () => ({ ok: true as const }), dispose: async () => {} };
  const merged = withDeviceHosts(local as never, hosts);
  assert.equal((await merged.list()).devices.length, 3);
  assert.equal(((await merged.capture({ platform: "android", deviceId: androidId })) as { data: string }).data, Buffer.from("PNGDATA").toString("base64"));
  assert.equal(((await merged.capture({ platform: "ios", deviceId: UDID })) as { data: string }).data, "bG9jYWw=");
  // Removal ends a hung command and removes the devices at once.
  hang = true;
  const pending = hosts.capture(androidId);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(hosts.activeCommandCount(), 1);
  assert.equal(await hosts.remove(added.host.id), true);
  assert.equal((await pending).ok, false);
  assert.equal(hosts.activeCommandCount(), 0);
  hang = false;
  assert.deepEqual((await hosts.devices()).devices, []);
  assert.equal((await hosts.capture(androidId)).ok, false);
});

test("3165: the settings command surface validates every field", async (t) => {
  const { hosts, dir } = await hostsWith(t, async () => ok("Darwin\n"));
  assert.equal((await runDeviceHostsCommand(hosts, { kind: "add", alias: "-bad" })).ok, false);
  const added = await runDeviceHostsCommand(hosts, { kind: "add", alias: "ok-host", port: 22 });
  assert.ok(added.ok && added.hosts.length === 1);
  assert.equal((await runDeviceHostsCommand(hosts, { kind: "trust", hostId: "x", keyType: "ssh ed25519", keyBase64: "AAAA" })).ok, false);
  assert.equal((await runDeviceHostsCommand(hosts, { kind: "nope" })).ok, false);
  assert.match(await readFile(join(dir, "device-hosts.json"), "utf8"), /ok-host/u);
});

function fakePort() {
  const device = { appearance: "light", content_size: "large" } as Record<string, string>;
  const tcc = new Map<string, number>();
  const log: string[] = [];
  let point: { latitude: number; longitude: number } | null = null;
  const port: SimulatorControlPort & { stickyAppearance?: boolean; stickyLocation?: boolean } = {
    listDevices: async () => "{}",
    pressButton: async () => {},
    rotate: async () => {},
    screenshot: async () => {},
    startRecording: async () => ({ stop: async () => {} }),
    async ui(_udid, option, value) {
      log.push(`ui ${option} ${value ?? ""}`);
      if (value && !(option === "appearance" && port.stickyAppearance)) device[option] = value;
      return `${device[option]}\n`;
    },
    listApps: async () => `{\n    "com.apple.mobilesafari" =     {\n        CFBundleDisplayName = Safari;\n        CFBundleIdentifier = "com.apple.mobilesafari";\n    };\n    "com.apple.Preferences" = {\n        CFBundleDisplayName = Settings;\n        CFBundleIdentifier = "com.apple.Preferences";\n    };\n}`,
    async privacy(_udid, action, service, bundleId) {
      log.push(`privacy ${action} ${service} ${bundleId}`);
      const name = { photos: "kTCCServicePhotos", microphone: "kTCCServiceMicrophone" }[service as string] ?? "";
      if (action === "reset") tcc.delete(name);
      else tcc.set(name, action === "grant" ? 2 : 0);
    },
    permissionRows: async () => [...tcc].map(([service, auth_value]) => ({ service, auth_value })),
    async setLocation(_udid, latitude, longitude) {
      log.push(`location ${latitude},${longitude}`);
      if (!port.stickyLocation) point = { latitude, longitude };
    },
    readLocation: async () => point,
  };
  return { port, log };
}

test("3166: the Tools drawer reads, sets and reads back appearance, text size and permissions, and hides what it cannot read", async () => {
  const { port, log } = fakePort();
  const controls = createSimulatorControls({ port });
  const read = await controls.control({ kind: "tools-read", udid: UDID });
  assert.ok(read.ok && read.tools?.appearance === "light" && read.tools.textSize === "large");
  assert.deepEqual(read.tools?.apps.map((app) => app.name), ["Safari", "Settings"]);
  const dark = await controls.control({ kind: "tools-appearance", udid: UDID, value: "dark" });
  assert.ok(dark.ok && dark.tools?.appearance === "dark", "the value is the one read back from the device");
  const size = await controls.control({ kind: "tools-text-size", udid: UDID, value: "extra-large" });
  assert.ok(size.ok && size.tools?.textSize === "extra-large");
  const grant = await controls.control({ kind: "tools-permission", udid: UDID, bundleId: "com.apple.mobilesafari", service: "photos", action: "grant" });
  assert.ok(grant.ok && grant.tools?.permissions.photos === "allowed" && grant.tools.permissions.microphone === "ask");
  const revoke = await controls.control({ kind: "tools-permission", udid: UDID, bundleId: "com.apple.mobilesafari", service: "photos", action: "revoke" });
  assert.ok(revoke.ok && revoke.tools?.permissions.photos === "denied");
  const reset = await controls.control({ kind: "tools-permission", udid: UDID, bundleId: "com.apple.mobilesafari", service: "photos", action: "reset" });
  assert.ok(reset.ok && reset.tools?.permissions.photos === "ask");
  assert.ok(log.some((line) => line === "ui appearance dark"));
  // A device that ignores the change is reported, not trusted.
  port.stickyAppearance = true;
  const stuck = await controls.control({ kind: "tools-appearance", udid: UDID, value: "light" });
  assert.ok(!stuck.ok && stuck.code === "tools_not_applied");
  // A device that does not report a value hides its control (null), and there is no location request at all.
  port.ui = async () => "unsupported\n";
  const hidden = await controls.control({ kind: "tools-read", udid: UDID });
  assert.ok(hidden.ok && hidden.tools?.appearance === null && hidden.tools.textSize === null);
  assert.equal(validateSimulatorControlRequest({ kind: "tools-location", udid: UDID, lat: 1, lon: 2 }).ok, false);
});

test("3166: tools requests are validated before any simctl runs", () => {
  for (const bad of [
    { kind: "tools-appearance", udid: UDID, value: "sepia" },
    { kind: "tools-text-size", udid: UDID, value: "huge" },
    { kind: "tools-permission", udid: UDID, bundleId: "x; rm -rf /", service: "photos", action: "grant" },
    { kind: "tools-permission", udid: UDID, bundleId: "com.apple.mobilesafari", service: "location", action: "grant" },
    { kind: "tools-permission", udid: UDID, bundleId: "com.apple.mobilesafari", service: "photos", action: "wipe" },
    { kind: "tools-read", udid: "not-a-udid" },
    { kind: "tools-read", udid: UDID, bundleId: "bad id" },
  ]) assert.equal(validateSimulatorControlRequest(bad).ok, false, JSON.stringify(bad));
  assert.equal(validateSimulatorControlRequest({ kind: "tools-read", udid: UDID.toLowerCase(), bundleId: "com.apple.mobilesafari" }).ok, true);
  assert.equal(parseAppearance("dark\n"), "dark");
  assert.equal(parseAppearance("unsupported"), null);
  assert.equal(parseTextSize("accessibility-large"), "accessibility-large");
  assert.equal(parseTextSize("weird"), null);
  assert.equal(parseListApps("").length, 0);
  assert.equal(permissionsFromRows([{ service: "kTCCServiceCalendar", auth_value: 0 }]).calendar, "denied");
});

test("3166: location is set and read back from the device; a device that ignores it, or reports none, is not trusted", async () => {
  const { port } = fakePort();
  const controls = createSimulatorControls({ port });
  const none = await controls.control({ kind: "tools-location-read", udid: UDID });
  assert.ok(none.ok && none.location === null);
  const set = await controls.control({ kind: "tools-location-set", udid: UDID, latitude: 48.8584, longitude: 2.2945 });
  assert.ok(set.ok && set.location?.latitude === 48.8584 && set.location.longitude === 2.2945);
  port.stickyLocation = true;
  const stuck = await controls.control({ kind: "tools-location-set", udid: UDID, latitude: 35.6586, longitude: 139.7454 });
  assert.ok(!stuck.ok && stuck.code === "tools_not_applied");
  for (const bad of [{ latitude: 91, longitude: 0 }, { latitude: 0, longitude: 181 }, { latitude: "1", longitude: 2 }, { latitude: Number.NaN, longitude: 0 }]) {
    assert.equal(validateSimulatorControlRequest({ kind: "tools-location-set", udid: UDID, ...bad }).ok, false);
  }
});
