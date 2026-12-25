// Run with: pnpm exec tsx --test tests/remote-control-tailscale.row3153.test.ts
// Row 3153: the Tailscale probe refuses when the CLI is absent or signed out, and serve on/off
// issue exactly the mapping commands for the loopback listener. A fake runner stands in for the
// CLI; no real tailnet is touched.
import assert from "node:assert/strict";
import test from "node:test";
import {
  probeTailscale,
  startTailscaleServe,
  stopTailscaleServe,
  type TailscaleRunner,
} from "../packages/desktop/src/main/remoteControl/remoteControlTailscale.ts";

function runner(handler: (args: readonly string[]) => Promise<{ code: number; stdout: string; stderr: string }>, calls: string[][]): TailscaleRunner {
  return async (args) => {
    calls.push([...args]);
    return handler(args);
  };
}

test("an absent CLI is refused as absent", async () => {
  const calls: string[][] = [];
  const probe = await probeTailscale(runner(async () => {
    throw Object.assign(new Error("spawn tailscale ENOENT"), { code: "ENOENT" });
  }, calls));
  assert.equal(probe.available, false);
  if (!probe.available) assert.equal(probe.reason, "absent");
  assert.deepEqual(calls, [["status", "--json"]]);
});

test("a signed-out CLI is refused as signed out", async () => {
  const probe = await probeTailscale(runner(async () => ({ code: 1, stdout: "", stderr: "Logged out." }), []));
  assert.equal(probe.available, false);
  if (!probe.available) assert.equal(probe.reason, "signed-out");
});

test("a running tailnet gives the .ts.net HTTPS address", async () => {
  const probe = await probeTailscale(runner(async () => ({
    code: 0,
    stdout: JSON.stringify({ BackendState: "Running", Self: { DNSName: "mac.example.ts.net." } }),
    stderr: "",
  }), []));
  assert.deepEqual(probe, { available: true, dnsName: "mac.example.ts.net", httpsUrl: "https://mac.example.ts.net" });
});

test("serve publishes the loopback port and off removes exactly that mapping", async () => {
  const calls: string[][] = [];
  const run = runner(async () => ({ code: 0, stdout: "", stderr: "" }), calls);
  const started = await startTailscaleServe(run, { available: true, dnsName: "mac.example.ts.net", httpsUrl: "https://mac.example.ts.net" }, "127.0.0.1:47831");
  assert.equal(started.httpsUrl, "https://mac.example.ts.net");
  await stopTailscaleServe(run);
  assert.deepEqual(calls, [
    ["serve", "--bg", "--https=443", "https+insecure://127.0.0.1:47831"],
    ["serve", "--https=443", "off"],
  ]);
});
