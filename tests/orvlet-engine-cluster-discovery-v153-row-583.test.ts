import assert from "node:assert/strict";
import test from "node:test";
import {
  buildOrvletBonjourPeer,
  buildOrvletClusterLoadFromWorkers,
  buildOrvletClusterWorker,
  collectOrvletDnsSdInstances,
  isOrvletClusterNodeIpv4,
  isTailscaleIpv4,
  orvletEngineClusterDiscoveryResultSchema,
  parseOrvletDnsSdBrowseLine,
  parseOrvletDnsSdResolveOutput,
  parseTailscaleStatusPeers,
} from "../packages/shared/src/orvlet-engine-cluster-discovery.ts";
import {
  ORVLET_CLUSTER_BROWSE_MS,
  ORVLET_CLUSTER_RESOLVE_MS,
  ORVLET_CLUSTER_TAILSCALE_MS,
  OrvletEngineClusterDiscovery,
  type ClusterDiscoveryCommandResult,
} from "../packages/desktop/src/main/orvletEngineClusterDiscovery.v153Row583.ts";

const browseOutput = [
  "12:00:00.123  Add        2   4 local.               _orvlet._tcp.        Orvlet on Studio",
  "12:00:00.124  Add        2   4 local.               _orvlet._tcp.        Orvlet on Studio",
  "12:00:00.125  Add        2   4 local.               _orvlet._tcp.        Unrelated HTTP service",
  "12:00:00.126  Add        2   4 other.               _orvlet._tcp.        Wrong domain",
  "12:00:00.127  Add        2   4 local.               _openai._tcp.        OpenAI only",
  "12:00:00.128  Rmv        2   4 local.               _orvlet._tcp.        Unrelated HTTP service",
].join("\n");

const resolvedOutput =
  "12:00:00.129  Orvlet\\032on\\032Studio._orvlet._tcp.local. can be reached at studio.local.:47832 (interface 4)\n\tapi=openai auth=key path=/v1 scheme=https version=1.2.3\n";

test("Bonjour parsing keeps only current Orvlet services and constructs a fixed authenticated API base", () => {
  const event = parseOrvletDnsSdBrowseLine(
    "12:00:00.123  Add        2   4 local. _orvlet._tcp. Orvlet on Studio",
  );
  assert.deepEqual(event, {
    action: "add",
    instance: "Orvlet on Studio",
    serviceType: "_orvlet._tcp",
    domain: "local.",
  });
  assert.equal(parseOrvletDnsSdBrowseLine("12:00:00.123 Add 2 4 local. _openai._tcp. Other"), null);
  assert.equal(
    parseOrvletDnsSdBrowseLine("12:00:00.123 Add 2 4 local. _orvlet._tcp. -option"),
    null,
  );
  assert.deepEqual(
    collectOrvletDnsSdInstances(browseOutput).map((item) => item.instance),
    ["Orvlet on Studio"],
  );

  const selected = event!;
  const resolved = parseOrvletDnsSdResolveOutput(resolvedOutput);
  assert(resolved);
  assert.equal(resolved.host, "studio.local");
  assert.equal(resolved.port, 47_832);
  assert.deepEqual(Object.fromEntries(Object.entries(resolved.txt)), {
    api: "openai",
    auth: "key",
    path: "/v1",
    scheme: "https",
    version: "1.2.3",
  });
  assert.deepEqual(buildOrvletBonjourPeer({ event: selected, resolved: resolved! }), {
    id: "_orvlet._tcp/Orvlet on Studio",
    displayName: "Orvlet on Studio",
    host: "studio.local",
    port: 47_832,
    scheme: "https",
    baseUrl: "https://studio.local:47832/v1",
    version: "1.2.3",
  });
});

test("Bonjour TXT records cannot choose another API path, scheme, host, or URL", () => {
  const event = parseOrvletDnsSdBrowseLine("12:00:00.123 Add 2 4 local. _orvlet._tcp. Peer")!;
  const valid = parseOrvletDnsSdResolveOutput(resolvedOutput)!;
  for (const txt of [
    { ...valid.txt, path: "/admin" },
    { ...valid.txt, scheme: "javascript" },
    { ...valid.txt, auth: "none" },
    { ...valid.txt, api: "mcp" },
  ]) {
    assert.equal(buildOrvletBonjourPeer({ event, resolved: { ...valid, txt } }), null);
  }
  assert.equal(
    parseOrvletDnsSdResolveOutput(resolvedOutput.replace("studio.local.", "user@host.local.")),
    null,
  );
  assert.equal(
    parseOrvletDnsSdResolveOutput(resolvedOutput.replace("studio.local.", "studio..local.")),
    null,
  );
  assert.equal(parseOrvletDnsSdResolveOutput(resolvedOutput.replace("47832", "70000")), null);
  assert.equal(parseOrvletDnsSdResolveOutput("not dns-sd output"), null);
});

test("Tailscale parsing returns only distinct online private peers and excludes self", () => {
  const peers = parseTailscaleStatusPeers(
    JSON.stringify({
      Self: { ID: "self", TailscaleIPs: ["100.64.0.2"] },
      Peer: {
        peer1: {
          Online: true,
          HostName: "Studio",
          DNSName: "studio.tailnet.ts.net.",
          TailscaleIPs: ["100.65.0.3"],
        },
        peer2: {
          Online: false,
          HostName: "Offline",
          DNSName: "offline.tailnet.ts.net.",
          TailscaleIPs: ["100.66.0.4"],
        },
        peer3: {
          Online: true,
          HostName: "Public",
          DNSName: "public.tailnet.ts.net.",
          TailscaleIPs: ["8.8.8.8"],
        },
        self: {
          Online: true,
          HostName: "Self",
          DNSName: "self.tailnet.ts.net.",
          TailscaleIPs: ["100.64.0.2"],
        },
        peer4: {
          Online: true,
          HostName: "Other address",
          DNSName: "other.tailnet.ts.net.",
          TailscaleIPs: ["100.65.0.3"],
        },
      },
      User: { "example@example.test": { LoginName: "not returned" } },
    }),
  );
  assert.deepEqual(peers, [
    {
      id: "peer1/100.65.0.3",
      displayName: "Studio",
      dnsName: "studio.tailnet.ts.net",
      address: "100.65.0.3",
    },
  ]);
  assert.deepEqual(parseTailscaleStatusPeers("{"), []);
  assert.equal(isTailscaleIpv4("100.64.0.1"), true);
  assert.equal(isTailscaleIpv4("100.127.255.255"), true);
  assert.equal(isTailscaleIpv4("100.63.255.255"), false);
  assert.equal(isTailscaleIpv4("100.128.0.1"), false);
  assert.equal(isTailscaleIpv4("100.64.999.1"), false);
});

test("cluster discovery uses only bounded discovery commands and never probes peers", async () => {
  const calls: Array<{ executable: string; args: readonly string[]; timeoutMs: number }> = [];
  const resultFor = (
    output: string,
    overrides: Partial<ClusterDiscoveryCommandResult> = {},
  ): ClusterDiscoveryCommandResult => ({
    available: true,
    output,
    exitCode: null,
    timedOut: false,
    truncated: false,
    ...overrides,
  });
  const service = new OrvletEngineClusterDiscovery({
    dnsSdPath: "/test/dns-sd",
    tailscalePath: "/test/tailscale",
    ownAddresses: () => ["100.64.0.2"],
    now: (() => {
      let time = 10;
      return () => time++;
    })(),
    runCommand: async (executable, args, timeoutMs) => {
      calls.push({ executable, args, timeoutMs });
      if (executable === "/test/dns-sd" && args[0] === "-B")
        return resultFor(browseOutput, { timedOut: true });
      if (executable === "/test/dns-sd" && args[0] === "-L") return resultFor(resolvedOutput);
      if (executable === "/test/tailscale") {
        return resultFor(
          JSON.stringify({
            Self: { ID: "self", TailscaleIPs: ["100.64.0.2"] },
            Peer: {
              peer1: {
                Online: true,
                HostName: "Studio",
                DNSName: "studio.tailnet.ts.net.",
                TailscaleIPs: ["100.65.0.3"],
              },
            },
          }),
          { exitCode: 0 },
        );
      }
      throw new Error(`Unexpected process: ${executable} ${args.join(" ")}`);
    },
  });
  const result = await service.browse();
  assert.deepEqual(
    result.bonjourPeers.map((peer) => peer.baseUrl),
    ["https://studio.local:47832/v1"],
  );
  assert.deepEqual(
    result.tailscalePeers.map((peer) => peer.address),
    ["100.65.0.3"],
  );
  assert.deepEqual(result.sources, { bonjour: "available", tailscale: "available" });
  assert.deepEqual(
    calls.map(({ executable, args }) => [executable, ...args]),
    [
      ["/test/dns-sd", "-B", "_orvlet._tcp", "local."],
      ["/test/tailscale", "status", "--json"],
      ["/test/dns-sd", "-L", "Orvlet on Studio", "_orvlet._tcp", "local."],
    ],
  );
  assert(
    calls.every(
      (call) =>
        call.timeoutMs > 0 &&
        call.timeoutMs <= Math.max(ORVLET_CLUSTER_BROWSE_MS, ORVLET_CLUSTER_TAILSCALE_MS),
    ),
  );
  assert.equal(calls.find((call) => call.args[0] === "-B")?.timeoutMs, ORVLET_CLUSTER_BROWSE_MS);
  assert.equal(calls.find((call) => call.args[0] === "-L")?.timeoutMs, ORVLET_CLUSTER_RESOLVE_MS);
  assert.equal(
    calls.find((call) => call.args[0] === "status")?.timeoutMs,
    ORVLET_CLUSTER_TAILSCALE_MS,
  );
  assert.deepEqual(result.errors, {});
  assert.equal(
    result.bonjourPeers.some((peer) => "key" in peer),
    false,
  );
  service.dispose();
});

test("unavailable local tools stay distinct from an empty peer list", async () => {
  const service = new OrvletEngineClusterDiscovery({
    runCommand: async () => ({
      available: false,
      output: "",
      exitCode: null,
      timedOut: false,
      truncated: false,
    }),
  });
  const result = await service.browse();
  assert.deepEqual(result.bonjourPeers, []);
  assert.deepEqual(result.tailscalePeers, []);
  assert.deepEqual(result.sources, { bonjour: "unavailable", tailscale: "unavailable" });
  assert.equal(result.errors.bonjour, "Bonjour discovery is not available on this Mac.");
  assert.equal(result.errors.tailscale, "Tailscale peer status is not available on this Mac.");
  assert.equal(orvletEngineClusterDiscoveryResultSchema.safeParse(result).success, true);
  service.dispose();
});

const workerBrowse = [
  "21:42:09.475  Add        2  -1 local.               _orvlet-cluster._tcp. Studio worker",
  "21:42:09.476  Add        2  -1 local.               _orvlet._tcp.        Orvlet on Studio",
  "21:42:09.477  Add        2  -1 local.               _orvlet-cluster._tcp. Gone worker",
  "21:42:09.478  Rmv        0  -1 local.               _orvlet-cluster._tcp. Gone worker",
].join("\n");
const workerResolve = (addr: string) =>
  `21:42:11.580  Studio\\032worker._orvlet-cluster._tcp.local. can be reached at localhost.:45555 (interface -1)\n proto=llama-rpc auth=tls-psk v=1 identity=pair-1 addr=${addr}\n`;

test("cluster workers come only from the fixed _orvlet-cluster._tcp record with a private address", () => {
  const events = collectOrvletDnsSdInstances(workerBrowse, "_orvlet-cluster._tcp");
  assert.deepEqual(events.map((event) => event.instance), ["Studio worker"]);
  assert.deepEqual(collectOrvletDnsSdInstances(workerBrowse).map((event) => event.instance), ["Orvlet on Studio"]);
  const event = events[0]!;
  const lan = parseOrvletDnsSdResolveOutput(workerResolve("192.168.1.20"))!;
  assert.deepEqual(buildOrvletClusterWorker({ event, resolved: lan }), {
    id: "_orvlet-cluster._tcp/Studio worker",
    displayName: "Studio worker",
    host: "localhost",
    address: "192.168.1.20",
    port: 45_555,
    identity: "pair-1",
  });
  const loopback = parseOrvletDnsSdResolveOutput(workerResolve("127.0.0.1"))!;
  assert.equal(buildOrvletClusterWorker({ event, resolved: loopback }), null, "loopback needs the local-only browse");
  assert.equal(buildOrvletClusterWorker({ event, resolved: loopback, allowLoopback: true })?.address, "127.0.0.1");
  for (const txt of [
    { ...lan.txt, proto: "http" },
    { ...lan.txt, auth: "none" },
    { ...lan.txt, v: "2" },
    { ...lan.txt, addr: "8.8.8.8" },
    { ...lan.txt, addr: "192.168.1.20; rm -rf /" },
    { ...lan.txt, identity: "bad identity" },
  ])
    assert.equal(buildOrvletClusterWorker({ event, resolved: { ...lan, txt } }), null, JSON.stringify(txt));
  assert.equal(buildOrvletClusterWorker({ event, resolved: { ...lan, port: 80 } }), null);
  const httpEvent = parseOrvletDnsSdBrowseLine("12:00:00.123 Add 2 4 local. _orvlet._tcp. Peer")!;
  assert.equal(buildOrvletClusterWorker({ event: httpEvent, resolved: lan }), null);
  for (const [address, ok] of [["10.0.0.2", true], ["172.16.0.1", true], ["172.32.0.1", false], ["169.254.3.4", true],
    ["100.64.0.1", true], ["127.0.0.1", false], ["0.0.0.0", false], ["010.0.0.1", false]] as const)
    assert.equal(isOrvletClusterNodeIpv4(address), ok, address);
});

test("discovered workers fill a cluster load only with a user-supplied pairing key", () => {
  const event = collectOrvletDnsSdInstances(workerBrowse, "_orvlet-cluster._tcp")[0]!;
  const worker = buildOrvletClusterWorker({ event, resolved: parseOrvletDnsSdResolveOutput(workerResolve("192.168.1.20"))! })!;
  const key = "ab".repeat(32);
  assert.deepEqual(buildOrvletClusterLoadFromWorkers([worker], key), {
    peers: [{ id: "studio-worker-1", address: "192.168.1.20", port: 45_555 }],
    pskIdentity: "pair-1",
    pskKey: key,
  });
  assert.throws(() => buildOrvletClusterLoadFromWorkers([worker], "not-a-key"));
  assert.throws(() => buildOrvletClusterLoadFromWorkers([], key));
  assert.throws(() => buildOrvletClusterLoadFromWorkers([worker, { ...worker, id: "x" }], key), /unique/u);
  assert.throws(() => buildOrvletClusterLoadFromWorkers([worker, { ...worker, port: 45_556, identity: "pair-2" }], key), /identity/u);
});

test("the cluster-worker browse is bounded, local-only on request, and never connects to a worker", async () => {
  const calls: string[][] = [];
  const service = new OrvletEngineClusterDiscovery({
    dnsSdPath: "/test/dns-sd",
    runCommand: async (executable, args) => {
      calls.push([executable, ...args]);
      const output = args.includes("-B") ? workerBrowse : workerResolve("127.0.0.1");
      return { available: true, output, exitCode: null, timedOut: args.includes("-B"), truncated: false };
    },
  });
  const local = await service.browseClusterWorkers({ localOnly: true });
  assert.equal(local.source, "available");
  assert.equal(local.localOnly, true);
  assert.deepEqual(local.workers.map((worker) => worker.address), ["127.0.0.1"]);
  assert.deepEqual(calls, [
    ["/test/dns-sd", "-lo", "-B", "_orvlet-cluster._tcp", "local."],
    ["/test/dns-sd", "-lo", "-L", "Studio worker", "_orvlet-cluster._tcp", "local."],
  ]);
  calls.length = 0;
  const network = await service.browseClusterWorkers();
  assert.deepEqual(network.workers, [], "a loopback record is not a network worker");
  assert.equal(network.unresolved, 1);
  assert.deepEqual(calls.map((call) => call.slice(1, 2)), [["-B"], ["-L"]]);
  service.dispose();
  assert.equal((await service.browseClusterWorkers()).source, "unavailable");
});
