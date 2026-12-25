// Run with: pnpm exec tsx --test tests/local-inference-discovery.row1226.test.ts
// specs/ollama-endpoint-pools.md "Discovery and enrollment": Bonjour parsing for `_ollama._tcp`
// and `_orvlet._tcp`, bounded Main browsing with a fake `dns-sd`, and no probing of a candidate.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildLocalInferenceCandidate,
  collectLocalInferenceInstances,
  localInferenceDiscoveryResultSchema,
  parseLocalInferenceBrowseLine,
  parseLocalInferenceResolveOutput,
} from "../packages/shared/src/local-inference-discovery.ts";
import {
  LocalInferenceEndpointDiscovery,
} from "../packages/desktop/src/main/localInferenceEndpointDiscovery.ts";
import {
  ORVLET_CLUSTER_BROWSE_MS,
  ORVLET_CLUSTER_RESOLVE_MS,
  type ClusterDiscoveryCommandResult,
} from "../packages/desktop/src/main/orvletEngineClusterDiscovery.v153Row583.ts";

const ollamaBrowse = [
  "Browsing for _ollama._tcp.local.",
  "DATE: ---Tue 13 Oct 2026---",
  "11:10:58.745  ...STARTING...",
  "Timestamp     A/R    Flags  if Domain               Service Type         Instance Name",
  // A loopback-only (`dns-sd -lo`) registration reports interface -1.
  "11:10:58.746  Add        2  -1 local.               _ollama._tcp.        Studio Ollama",
  "11:10:58.747  Add        2   4 local.               _ollama._tcp.        Second Mac",
  "11:10:58.748  Add        2   4 example.com.         _ollama._tcp.        Public",
  "11:10:58.749  Add        2   4 local.               _ollama._tcp.        -option",
  "11:10:58.750  Rmv        2   4 local.               _ollama._tcp.        Second Mac",
  "11:10:58.751  Add        2   4 local.               _ollama._tcp.        Second Mac",
].join("\n");
const orvletBrowse = [
  "11:10:58.760  Add        2   4 local.               _orvlet._tcp.        Orvlet on Studio",
  "11:10:58.761  Add        2   4 local.               _openai._tcp.        Unrelated",
].join("\n");

test("browse rows of both service types are parsed, deduplicated and kept in first-seen order", () => {
  assert.deepEqual(parseLocalInferenceBrowseLine(ollamaBrowse.split("\n")[4]!), {
    action: "add", instance: "Studio Ollama", serviceType: "_ollama._tcp", domain: "local.",
  });
  assert.equal(parseLocalInferenceBrowseLine("11:10:58.761  Add 2 4 local. _openai._tcp. Unrelated"), null);
  assert.deepEqual(
    collectLocalInferenceInstances(`${ollamaBrowse}\n${orvletBrowse}`).map((event) => `${event.serviceType}/${event.instance}`),
    ["_ollama._tcp/Studio Ollama", "_ollama._tcp/Second Mac", "_orvlet._tcp/Orvlet on Studio"],
  );
});

test("an Ollama record rebuilds a fixed /v1 URL; TXT text never chooses a path, host or command", () => {
  const event = parseLocalInferenceBrowseLine("11:10:58.746  Add 2 -1 local. _ollama._tcp. Studio Ollama")!;
  const resolved = parseLocalInferenceResolveOutput(
    "11:11:00.758  Studio\\032Ollama._ollama._tcp.local. can be reached at localhost.:18999 (interface -1)\n\tpath=/admin token=secret\n",
  );
  assert.equal(resolved?.host, "localhost");
  assert.equal(resolved?.port, 18_999);
  assert.deepEqual(Object.fromEntries(Object.entries(resolved!.txt)), { path: "/admin", token: "secret" });
  assert.deepEqual(buildLocalInferenceCandidate({ event, resolved: resolved! }), {
    id: "_ollama._tcp/Studio Ollama", displayName: "Studio Ollama", serviceType: "_ollama._tcp", kind: "ollama",
    host: "localhost", port: 18_999, scheme: "http", baseUrl: "http://localhost:18999/v1", requiresKey: false,
  });
  for (const output of [
    "not resolved",
    "peer can be reached at public.example:11434",
    "peer can be reached at $(touch-pwned).local:11434",
    "peer can be reached at ollama.local:70000",
  ]) {
    const bad = parseLocalInferenceResolveOutput(output);
    assert.equal(bad === null ? null : buildLocalInferenceCandidate({ event, resolved: bad }), null, output);
  }
});

test("an Orvlet Engine record needs the fixed key-protected OpenAI TXT facts and marks the key requirement", () => {
  const event = parseLocalInferenceBrowseLine("11:10:58.760  Add 2 4 local. _orvlet._tcp. Orvlet on Studio")!;
  const valid = parseLocalInferenceResolveOutput(
    "11:10:58.770  Orvlet\\032on\\032Studio._orvlet._tcp.local. can be reached at studio.local.:47832 (interface 4)\n\tapi=openai auth=key path=/v1 scheme=https version=1.2.3\n",
  )!;
  assert.deepEqual(buildLocalInferenceCandidate({ event, resolved: valid }), {
    id: "_orvlet._tcp/Orvlet on Studio", displayName: "Orvlet on Studio", serviceType: "_orvlet._tcp", kind: "orvlet-engine",
    host: "studio.local", port: 47_832, scheme: "https", baseUrl: "https://studio.local:47832/v1", requiresKey: true, version: "1.2.3",
  });
  for (const txt of [
    { ...valid.txt, path: "/admin" },
    { ...valid.txt, scheme: "javascript" },
    { ...valid.txt, auth: "none" },
    { ...valid.txt, api: "native" },
  ]) {
    assert.equal(buildLocalInferenceCandidate({ event, resolved: { ...valid, txt } }), null);
  }
});

test("Main runs one bounded browse per service type, resolves each instance once and never contacts an endpoint", async () => {
  const calls: Array<{ executable: string; args: readonly string[]; timeoutMs: number }> = [];
  const resultFor = (output: string, overrides: Partial<ClusterDiscoveryCommandResult> = {}): ClusterDiscoveryCommandResult => ({
    available: true, output, exitCode: null, timedOut: false, truncated: false, ...overrides,
  });
  const service = new LocalInferenceEndpointDiscovery({
    dnsSdPath: "/test/dns-sd",
    now: (() => { let time = 10; return () => time++; })(),
    runCommand: async (executable, args, timeoutMs) => {
      calls.push({ executable, args, timeoutMs });
      if (executable !== "/test/dns-sd") throw new Error(`Unexpected process: ${executable}`);
      if (args[0] === "-B") return resultFor(args[1] === "_ollama._tcp" ? ollamaBrowse : orvletBrowse, { timedOut: true });
      if (args[0] === "-L" && args[1] === "Studio Ollama") return resultFor("x can be reached at localhost.:18999 (interface -1)\n\t\n");
      if (args[0] === "-L" && args[1] === "Second Mac") return resultFor("x can be reached at second.local.:11434 (interface 4)\n\t\n");
      if (args[0] === "-L" && args[1] === "Orvlet on Studio") return resultFor("", { timedOut: true });
      throw new Error(`Unexpected args: ${args.join(" ")}`);
    },
  });
  const first = service.browse();
  const second = service.browse();
  assert.equal(first, second, "a second click shares the running browse");
  const result = await first;
  assert.ok(localInferenceDiscoveryResultSchema.safeParse(result).success);
  assert.deepEqual(result.candidates.map((candidate) => candidate.baseUrl), ["http://localhost:18999/v1", "http://second.local:11434/v1"]);
  assert.equal(result.source, "available");
  assert.equal(result.unresolved, 1);
  assert.equal(result.truncated, false);
  const browses = calls.filter((call) => call.args[0] === "-B");
  assert.deepEqual(browses.map((call) => call.args), [["-B", "_ollama._tcp", "local."], ["-B", "_orvlet._tcp", "local."]]);
  assert.ok(browses.every((call) => call.timeoutMs === ORVLET_CLUSTER_BROWSE_MS));
  const resolves = calls.filter((call) => call.args[0] === "-L");
  assert.equal(resolves.length, 3);
  assert.ok(resolves.every((call) => call.timeoutMs === ORVLET_CLUSTER_RESOLVE_MS));
  // Only dns-sd ran: no HTTP probe, no key exchange, no other executable.
  assert.ok(calls.every((call) => call.executable === "/test/dns-sd"));
});

test("a record without TXT data resolves even though dns-sd prints no TXT line and the resolve times out", async () => {
  // Captured from /usr/bin/dns-sd -L on macOS for a `dns-sd -lo -R` registration with no TXT record.
  const realResolve = [
    "Lookup Studio Ollama._ollama._tcp.local.",
    "DATE: ---Sat 17 Oct 2026---",
    "16:27:40.963  ...STARTING...",
    "16:27:40.966  Studio\\032Ollama._ollama._tcp.local. can be reached at localhost.:45998 (interface -1)",
    "",
  ].join("\n");
  const service = new LocalInferenceEndpointDiscovery({
    runCommand: async (_executable, args) => {
      if (args[0] === "-B") {
        return { available: true, output: args[1] === "_ollama._tcp" ? ollamaBrowse.split("\n").slice(0, 5).join("\n") : "", exitCode: null, timedOut: true, truncated: false };
      }
      if (args[1] === "Studio Ollama") return { available: true, output: realResolve, exitCode: null, timedOut: true, truncated: false };
      return { available: true, output: "Lookup x\n", exitCode: null, timedOut: true, truncated: false };
    },
  });
  const result = await service.browse();
  assert.deepEqual(result.candidates.map((candidate) => candidate.baseUrl), ["http://localhost:45998/v1"]);
  assert.equal(result.unresolved, 0);
});

test("missing Bonjour support is distinct from an empty browse", async () => {
  const unavailable = new LocalInferenceEndpointDiscovery({
    runCommand: async () => ({ available: false, output: "", exitCode: null, timedOut: false, truncated: false }),
  });
  const missing = await unavailable.browse();
  assert.equal(missing.source, "unavailable");
  assert.match(missing.error ?? "", /not available/u);
  const empty = new LocalInferenceEndpointDiscovery({
    runCommand: async () => ({ available: true, output: "Browsing for _ollama._tcp.local.\n", exitCode: null, timedOut: true, truncated: false }),
  });
  const none = await empty.browse();
  assert.equal(none.source, "available");
  assert.deepEqual(none.candidates, []);
  assert.equal(none.error, undefined);
  unavailable.dispose();
  assert.equal((await unavailable.browse()).source, "unavailable");
});
