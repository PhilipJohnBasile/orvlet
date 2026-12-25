// Row 1198 with the real dns-sd runner (specs/orvlet-engine-peer-discovery-v153-row-1198.md,
// "Real dns-sd acceptance"). Two test `_orvlet._tcp` services are registered on this Mac with
// `/usr/bin/dns-sd -lo -R` (mDNSResponder's local-only interface: nothing is multicast on a network
// interface, so no Local Network prompt), one with a valid TXT record and one malformed. The
// product's browse then runs real `dns-sd -lo -B` / `-L` children through the production bounded
// runner. Skipped where /usr/bin/dns-sd does not exist.
// Run with: pnpm exec tsx --test tests/orvlet-engine-peer-discovery-real-dns-sd.row1198.test.ts
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import test from "node:test";
import { orvletEngineClusterDiscoveryResultSchema } from "../packages/shared/src/orvlet-engine-cluster-discovery.ts";
import {
  ORVLET_CLUSTER_DNS_SD_PATH,
  OrvletEngineClusterDiscovery,
  runBoundedDiscoveryCommand,
} from "../packages/desktop/src/main/orvletEngineClusterDiscovery.v153Row583.ts";

const dnsSdAvailable = process.platform === "darwin" && existsSync(ORVLET_CLUSTER_DNS_SD_PATH);
const suffix = `${process.pid}-${Date.now().toString(36)}`;
const validName = `Orvlet 1198 Nearby ${suffix}`;
const malformedName = `Orvlet 1198 Malformed ${suffix}`;
const validPort = 47_000 + (process.pid % 1000);

/** Registers one local-only service and resolves once mDNSResponder reports it active. */
function register(name: string, port: number, txt: string[]): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      ORVLET_CLUSTER_DNS_SD_PATH,
      ["-lo", "-R", name, "_orvlet._tcp", "local.", String(port), ...txt],
      { stdio: ["ignore", "pipe", "ignore"], shell: false },
    );
    let output = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`dns-sd -R did not register ${name}: ${output}`));
    }, 5_000);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      output += chunk;
      if (/Name now registered and active/u.test(output)) {
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function stop(child: ChildProcess | undefined): void {
  if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
}

/** dns-sd children of this test process that are still alive. */
function liveDnsSdChildren(): string[] {
  const table = execFileSync("/bin/ps", ["-o", "pid=,ppid=,command=", "-ax"], { encoding: "utf8" });
  return table
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => {
      const [, ppid] = line.split(/\s+/u);
      return ppid === String(process.pid) && line.includes("dns-sd") && line.includes("_orvlet._tcp") && !line.includes(" -R ");
    });
}

test(
  "row 1198: the real dns-sd runner lists a valid engine advertised on this Mac and omits a malformed one",
  { skip: dnsSdAvailable ? false : "needs /usr/bin/dns-sd (macOS)" },
  async () => {
    const valid = await register(validName, validPort, [
      "api=openai",
      "auth=key",
      "path=/v1",
      "scheme=http",
      "version=row1198-test",
    ]);
    const malformed = await register(malformedName, validPort + 1, [
      "api=openai",
      "auth=key",
      "path=/admin",
      "scheme=http",
    ]);
    const children = new Set<ChildProcess>();
    const calls: Array<{ executable: string; args: readonly string[] }> = [];
    const service = new OrvletEngineClusterDiscovery({
      tailscalePath: "/nonexistent/orvlet-row1198/tailscale",
      ownAddresses: () => [],
      // The production bounded runner (real child processes), recorded.
      runCommand: (executable, args, timeoutMs, done) => {
        calls.push({ executable, args });
        return runBoundedDiscoveryCommand(children, executable, args, timeoutMs, done);
      },
    });
    try {
      const result = await service.browse({ localOnly: true });
      assert.equal(orvletEngineClusterDiscoveryResultSchema.safeParse(result).success, true);
      assert.equal(result.sources.bonjour, "available");
      const ours = result.bonjourPeers.filter((peer) => peer.displayName.endsWith(suffix));
      assert.deepEqual(
        ours.map(({ displayName, port, scheme, baseUrl, version }) => ({ displayName, port, scheme, baseUrl, version })),
        [
          {
            displayName: validName,
            port: validPort,
            scheme: "http",
            baseUrl: `http://${ours[0]?.host}:${validPort}/v1`,
            version: "row1198-test",
          },
        ],
      );
      assert.ok(ours[0]!.host.length > 0, "the endpoint uses the resolved host");
      assert.equal("key" in ours[0]!, false, "discovery never carries a LAN key");
      assert.equal(
        result.bonjourPeers.some((peer) => peer.displayName === malformedName),
        false,
        "the malformed-TXT instance is not listed",
      );
      // Only dns-sd browse/resolve on the local-only interface, plus the absent tailscale read.
      const dnsSdCalls = calls.filter(({ executable }) => executable === ORVLET_CLUSTER_DNS_SD_PATH);
      assert.ok(dnsSdCalls.length >= 3, `browse plus both resolves ran: ${JSON.stringify(calls)}`);
      for (const { args } of dnsSdCalls) {
        assert.equal(args[0], "-lo");
        assert.ok(args[1] === "-B" || args[1] === "-L", `only -B/-L: ${args.join(" ")}`);
      }
      assert.ok(dnsSdCalls.some(({ args }) => args[1] === "-L" && args[2] === malformedName), "the malformed one was resolved and rejected");
      const others = calls.filter(({ executable }) => executable !== ORVLET_CLUSTER_DNS_SD_PATH);
      assert.deepEqual(others.map(({ args }) => args.join(" ")), ["status --json"]);
      assert.equal(
        calls.some(({ executable, args }) => /curl|fetch|wget|nc$/u.test(executable) || args.some((arg) => /\/v1\/|models|chat/u.test(arg))),
        false,
        "no probe, model list or chat request reaches a discovered peer",
      );
      // Every browse/resolve child has exited.
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.deepEqual(liveDnsSdChildren(), []);
      const receiptPath = process.env.ORVLET_ROW1198_RECEIPT;
      if (receiptPath) {
        const { writeFileSync } = await import("node:fs");
        writeFileSync(
          receiptPath,
          `${JSON.stringify(
            {
              row: 1198,
              recordedAt: new Date().toISOString(),
              dnsSd: ORVLET_CLUSTER_DNS_SD_PATH,
              mDNSResponder: execFileSync(ORVLET_CLUSTER_DNS_SD_PATH, ["-V"], { encoding: "utf8", timeout: 3_000 }).trim(),
              registered: [
                { name: validName, port: validPort, txt: "api=openai auth=key path=/v1 scheme=http version=row1198-test" },
                { name: malformedName, port: validPort + 1, txt: "api=openai auth=key path=/admin scheme=http" },
              ],
              runnerCalls: calls.map(({ executable, args }) => [executable, ...args]),
              listedTestPeers: ours,
              malformedListed: result.bonjourPeers.some((peer) => peer.displayName === malformedName),
              unresolved: result.unresolved,
              sources: result.sources,
            },
            null,
            2,
          )}\n`,
        );
      }
    } finally {
      service.dispose();
      for (const child of children) stop(child);
      stop(valid);
      stop(malformed);
    }
  },
);

test(
  "row 1198: disposing a real dns-sd browse before its deadline stops the child runner",
  { skip: dnsSdAvailable ? false : "needs /usr/bin/dns-sd (macOS)" },
  async () => {
    const valid = await register(`${validName} dispose`, validPort + 2, [
      "api=openai",
      "auth=key",
      "path=/v1",
      "scheme=http",
    ]);
    // The default (production) runner: the service owns and terminates its children.
    const service = new OrvletEngineClusterDiscovery({
      tailscalePath: "/nonexistent/orvlet-row1198/tailscale",
      ownAddresses: () => [],
      browseMs: 10_000,
    });
    try {
      const started = Date.now();
      const pending = service.browse({ localOnly: true });
      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.equal(liveDnsSdChildren().some((line) => line.includes(" -B ")), true, "the real browse child is running");
      service.dispose();
      const result = await pending;
      assert.ok(Date.now() - started < 5_000, "dispose ends the browse long before its 10 s deadline");
      assert.equal(result.bonjourPeers.length, 0);
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      assert.deepEqual(liveDnsSdChildren(), [], "no dns-sd browse/resolve child survives dispose");
    } finally {
      service.dispose();
      stop(valid);
    }
  },
);
