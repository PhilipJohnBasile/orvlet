// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/linux-host-setup.row3058.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { describeProblems, installNames, planSetup, runHostSetup, setupCommand, type HostProbe } from "../src/browser/linux-host-setup.ts";

const base: HostProbe = {
  platform: "linux", isRoot: false, hasSudo: true, hasApt: true,
  sandboxSwitches: { appArmorRestrictsUserns: "0", unprivilegedUsernsClone: null, maxUserNamespaces: "15000" },
  appArmorAvailable: true, missingPackages: [], profileCurrent: false,
};

test("a healthy host and a non-Linux host need nothing", () => {
  assert.equal(planSetup(base).ok, true);
  assert.equal(planSetup({ ...base, platform: "darwin" }).supported, false);
});

test("a restricted AppArmor namespace needs the profile; missing packages are listed; installed profile is current", () => {
  const blocked = planSetup({ ...base, sandboxSwitches: { ...base.sandboxSwitches, appArmorRestrictsUserns: "1" }, missingPackages: ["libnss3"] });
  assert.deepEqual([blocked.sandboxBlocked, blocked.needsProfile, blocked.installPackages, blocked.ok], [true, true, ["libnss3"], false]);
  assert.equal(planSetup({ ...base, sandboxSwitches: { ...base.sandboxSwitches, appArmorRestrictsUserns: "1" }, profileCurrent: true }).ok, true);
  assert.equal(planSetup({ ...base, hasApt: false, missingPackages: ["libnss3"] }).installPackages.length, 0);
});

test("the command matches how the server was started, with sudo only when needed and available", () => {
  const started = { execPath: "/usr/bin/node", scriptPath: "/opt/my tools/orvlet.cjs" };
  assert.equal(setupCommand(started, { isRoot: false, hasSudo: true }), "sudo /usr/bin/node '/opt/my tools/orvlet.cjs' browser setup");
  assert.equal(setupCommand(started, { isRoot: true, hasSudo: true }), "/usr/bin/node '/opt/my tools/orvlet.cjs' browser setup");
  assert.equal(setupCommand({ execPath: "/usr/bin/orvlet" }, { isRoot: false, hasSudo: false }), "/usr/bin/orvlet browser setup");
  const lines = describeProblems(planSetup({ ...base, missingPackages: ["libnss3"] }), "sudo orvlet browser setup");
  assert.match(lines.join("\n"), /libnss3[\s\S]*Run this once to fix it: sudo orvlet browser setup/);
});

// Fake apt answering like a host whose archive holds the given versions; a name absent from `versions` is virtual.
function fakeApt(versions: Record<string, string>) {
  const calls: string[][] = [];
  const run = async (file: string, args: string[]) => {
    calls.push([file, ...args]);
    if (file === "/usr/bin/apt-cache" && args[0] === "policy") {
      const name = args[1] ?? "";
      return { code: 0, stdout: `${name}:\n  Installed: (none)\n  Candidate: ${versions[name] ?? "(none)"}\n  Version table:\n`, stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  return { run, calls };
}

test("a t64-renamed library is installed under the name apt can install (Ubuntu 26.04 live failure)", async () => {
  // Ubuntu 24.04+: libasound2 is only virtual ("has no installation candidate"); libasound2t64 is the real package.
  const ubuntu = fakeApt({ libasound2t64: "1.2.14-1ubuntu1", libnss3: "2:3.110-1", libcups2t64: "2.4.12-1" });
  assert.deepEqual(await installNames(ubuntu.run, ["libnss3", "libasound2", "libcups2", "fonts-liberation"]), ["libnss3", "libasound2t64", "libcups2t64", "fonts-liberation"]);
  // Debian 12: the old names are real packages and the t64 names do not exist.
  const debian = fakeApt({ libasound2: "1.2.8-1+b1", libcups2: "2.4.2-3" });
  assert.deepEqual(await installNames(debian.run, ["libasound2", "libcups2"]), ["libasound2", "libcups2"]);
  // Neither spelling known: passed unchanged so apt reports it.
  assert.deepEqual(await installNames(fakeApt({}).run, ["libasound2"]), ["libasound2"]);
});

test("the root run passes the t64 names to apt-get install, after apt-get update", async () => {
  const apt = fakeApt({ libasound2t64: "1.2.14-1ubuntu1", libnss3: "2:3.110-1" });
  const report = await runHostSetup({
    started: { execPath: "/usr/bin/node", scriptPath: "/opt/orvlet.cjs" },
    run: apt.run,
    probe: { ...base, isRoot: true, missingPackages: ["libnss3", "libasound2", "fonts-liberation"] },
  });
  assert.equal(report.exitCode, 0);
  const install = apt.calls.find((call) => call[0] === "/usr/bin/apt-get" && call[1] === "install");
  assert.deepEqual(install, ["/usr/bin/apt-get", "install", "-y", "--no-install-recommends", "libnss3", "libasound2t64", "fonts-liberation"]);
  const updateAt = apt.calls.findIndex((call) => call[1] === "update");
  const policyAt = apt.calls.findIndex((call) => call[0] === "/usr/bin/apt-cache");
  assert.ok(updateAt >= 0 && updateAt < policyAt, "apt-cache policy runs after apt-get update");
  assert.match(report.lines.join("\n"), /Installed: libnss3, libasound2t64, fonts-liberation\./);
});
