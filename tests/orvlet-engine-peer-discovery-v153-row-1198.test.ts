// Row 1198 independently exercises the shared row-583 discovery service as the provider setup source.
// Run with: pnpm exec tsx --test tests/orvlet-engine-peer-discovery-v153-row-1198.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { orvletEngineClusterDiscoveryResultSchema } from "../packages/shared/src/orvlet-engine-cluster-discovery.ts";
import {
  OrvletEngineClusterDiscovery,
  type ClusterDiscoveryCommandResult,
} from "../packages/desktop/src/main/orvletEngineClusterDiscovery.v153Row583.ts";

const browseOutput = [
  "12:00:00.123  Add        2   4 local.               _orvlet._tcp.        Nearby Engine",
  "12:00:00.124  Add        2   4 local.               _orvlet._tcp.        Malformed Engine",
  "12:00:00.125  Add        2   4 local.               _http._tcp.           Unrelated service",
].join("\n");

function resolveOutput(name: string, txt: string) {
  return `12:00:00.129  ${name.replaceAll(" ", "\\032")}._orvlet._tcp.local. can be reached at studio.local.:47832 (interface 4)\n\t${txt}\n`;
}

const available = (output: string, exitCode: number | null = null): ClusterDiscoveryCommandResult => ({
  available: true,
  output,
  exitCode,
  timedOut: false,
  truncated: false,
});

test("row 1198 consumes validated discoveries without probing or silently connecting to peers", async () => {
  const calls: Array<{ executable: string; args: readonly string[] }> = [];
  const service = new OrvletEngineClusterDiscovery({
    dnsSdPath: "/fake/dns-sd",
    tailscalePath: "/fake/tailscale",
    ownAddresses: () => [],
    runCommand: async (executable, args) => {
      calls.push({ executable, args });
      if (executable === "/fake/dns-sd" && args[0] === "-B") return available(browseOutput, 0);
      if (executable === "/fake/dns-sd" && args[0] === "-L" && args[1] === "Nearby Engine") {
        return available(resolveOutput("Nearby Engine", "api=openai auth=key path=/v1 scheme=https version=1.2.3"));
      }
      if (executable === "/fake/dns-sd" && args[0] === "-L" && args[1] === "Malformed Engine") {
        return available(resolveOutput("Malformed Engine", "api=openai auth=key path=/admin scheme=http"));
      }
      if (executable === "/fake/tailscale" && args.join(" ") === "status --json") {
        return { available: false, output: "", exitCode: null, timedOut: false, truncated: false };
      }
      throw new Error(`Unexpected peer operation: ${executable} ${args.join(" ")}`);
    },
  });

  try {
    const result = await service.browse();
    assert.equal(orvletEngineClusterDiscoveryResultSchema.safeParse(result).success, true);
    assert.deepEqual(result.bonjourPeers.map(({ baseUrl, scheme }) => [baseUrl, scheme]), [
      ["https://studio.local:47832/v1", "https"],
    ]);
    assert.deepEqual(result.tailscalePeers, []);
    assert.equal(result.sources.bonjour, "available");
    assert.equal(result.sources.tailscale, "unavailable");
    assert.equal("key" in result.bonjourPeers[0]!, false, "discovery never carries the peer's LAN key");
    assert.deepEqual(calls.map(({ executable, args }) => [executable, ...args]).sort((left, right) => left.join(" ").localeCompare(right.join(" "))), [
      ["/fake/dns-sd", "-B", "_orvlet._tcp", "local."],
      ["/fake/dns-sd", "-L", "Malformed Engine", "_orvlet._tcp", "local."],
      ["/fake/dns-sd", "-L", "Nearby Engine", "_orvlet._tcp", "local."],
      ["/fake/tailscale", "status", "--json"],
    ]);
    assert.equal(calls.some(({ args }) => args.some((arg) => /curl|fetch|chat\/completions|models/u.test(arg))), false);
  } finally {
    service.dispose();
  }
});

test("the production child runner can be disposed before its browse deadline", async () => {
  const { access, chmod, mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = await mkdtemp(join(tmpdir(), "orvlet-engine-peer-discovery-"));
  const dnsSdPath = join(directory, "dns-sd");
  const tailscalePath = join(directory, "tailscale");
  const browseStartedPath = join(directory, "browse-started");
  await writeFile(dnsSdPath, `#!/bin/sh
if [ "$1" = "-B" ]; then
  printf '%s\\n' '12:00:00.123  Add        2   4 local.               _orvlet._tcp.        Nearby Engine'
  : > '${browseStartedPath}'
  exec sleep 30
fi
if [ "$1" = "-L" ]; then
  printf '%s\\n' '12:00:00.129  Nearby\\\\032Engine._orvlet._tcp.local. can be reached at studio.local.:47832 (interface 4)'
  printf '%s\\n' ' api=openai auth=key path=/v1 scheme=http'
fi
`, "utf8");
  await writeFile(tailscalePath, "#!/bin/sh\nprintf '%s\\n' '{\"Self\":{\"ID\":\"self\"},\"Peer\":{}}'\n", "utf8");
  await Promise.all([chmod(dnsSdPath, 0o755), chmod(tailscalePath, 0o755)]);

  const service = new OrvletEngineClusterDiscovery({ dnsSdPath, tailscalePath, browseMs: 5_000, resolveMs: 1_000, tailscaleMs: 1_000 });
  try {
    const pending = service.browse();
    const deadline = Date.now() + 1_000;
    while (Date.now() < deadline) {
      try {
        await access(browseStartedPath);
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    await access(browseStartedPath);
    service.dispose();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("browse outlived service disposal")), 1_500);
      }),
    ]).finally(() => {
      if (timeout) clearTimeout(timeout);
    });
    assert.deepEqual(result.bonjourPeers, []);
    assert.match(result.errors.bonjour ?? "", /stopped/u);
  } finally {
    service.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
