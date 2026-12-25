// Listen through the macOS Accessibility API independently of Chromium and the DOM.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { waitFor } from "./desktop-acceptance-helpers.mjs";

const hash = async (path) => createHash("sha256").update(await readFile(path)).digest("hex");
const working = "Fixture title is working";
const approval = "Approval needed in Fixture title: Change a file";
const finished = "Fixture title finished";
const plan = "Plan ready for review in Fixture title";
const failed = "Fixture title failed";
const expected = [working, approval, finished, working, plan, finished, working, failed, working, finished];

export async function watchMacAnnouncements({ app, home }, output, report) {
  assert.equal(process.platform, "darwin");
  const owned = await app.evaluate(({ app }) => ({
    pid: process.pid, home: process.env.ORVLET_DESKTOP_HOME_DIR, profile: app.getPath("userData"),
  }));
  assert.equal(owned.pid, app.process().pid);
  assert.equal(owned.home, home);
  assert.match(home, /\/orvlet-acp-test-[a-zA-Z0-9]+$/u);
  assert.equal(await realpath(owned.profile), await realpath(join(home, "electron-profile")));
  const source = fileURLToPath(new URL("./native-announcements.row1652.swift", import.meta.url));
  const scratch = await mkdtemp(join(output, "observer-"));
  const binary = join(scratch, "observe");
  const events = [];
  const status = report.macAccessibility = { swiftSha256: await hash(source), events };
  let child;
  let closed;
  let failure;
  const close = async () => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    if (closed) await closed;
    await rm(scratch, { recursive: true, force: true });
  };
  try {
    await promisify(execFile)("/usr/bin/xcrun", ["swiftc", "-warnings-as-errors", source, "-o", binary], { timeout: 60_000 });
    status.helperSha256 = await hash(binary);
    status.enabled = await app.evaluate(({ app }) => {
      app.setAccessibilitySupportEnabled(true);
      return app.isAccessibilitySupportEnabled();
    });
    assert.equal(status.enabled, true);
    child = spawn(binary, [String(owned.pid)], { stdio: ["ignore", "pipe", "inherit"] });
    closed = new Promise((resolve) => child.once("close", resolve));
    child.on("error", (error) => { failure = error; });
    createInterface({ input: child.stdout }).on("line", (line) => {
      try {
        const value = JSON.parse(line);
        if (value.error) failure = new Error(value.error);
        else if (value.ready) status.ready = true;
        else events.push(value);
      } catch (error) { failure = error; }
    });
    const valid = () => {
      if (failure) throw failure;
      assert.equal(child.exitCode, null, "The Mac Accessibility observer exited early");
      assert.equal(child.signalCode, null);
      return status.ready;
    };
    await waitFor(valid, "the Mac Accessibility observer to attach", 10_000);
    return {
      close,
      async verify() {
        const phrases = () => events.flatMap((event) => event.matches);
        await waitFor(() => valid() && phrases().length >= expected.length, "all native live-region changes", 8_000);
        await delay(300);
        valid();
        for (const event of events) {
          assert.equal(event.event, "AXLiveRegionChanged");
          assert.equal(event.atomic, true);
          assert.equal(event.role, "AXGroup");
          for (const phrase of event.matches) {
            const urgent = [approval, plan, failed].includes(phrase);
            assert.equal(event.live, urgent ? "assertive" : "polite");
            assert.equal(event.subrole, urgent ? "AXApplicationAlert" : "AXApplicationStatus");
          }
        }
        assert.deepEqual(phrases(), expected, "macOS observed each state in order without duplicate approval or plan changes");
        status.passed = true;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
