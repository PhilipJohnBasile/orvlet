// Run with: pnpm exec tsx --test tests/mcp-bonjour-discovery.test.ts
// specs/bonjour-mcp-discovery.md: the dns-sd output parser, and Main's browser against a fake
// `dns-sd` executable run as a real child process (bounded time, processes killed, duplicates
// merged, drafts without credentials, the "not available" error). The real /usr/bin/dns-sd is not
// run here.
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  collectDnsSdBrowseInstances,
  mcpBonjourServerDraft,
  parseDnsSdBrowseLine,
  parseDnsSdLookupOutput,
  parseDnsSdTxtLine,
} from "../packages/shared/src/mcp-bonjour.ts";
import { McpBonjourBrowser } from "../packages/desktop/src/main/mcpDiscovery/mcpBonjourBrowser.ts";

const BROWSE_OUTPUT = [
  "Browsing for _mcp._tcp",
  "DATE: ---Wed 30 Sep 2026---",
  "12:00:00.000  ...STARTING...",
  "Timestamp     A/R    Flags  if Domain               Service Type         Instance Name",
  "12:00:00.101  Add        3   4 local.               _mcp._tcp.           Build Tools",
  "12:00:00.102  Add        3  14 local.               _mcp._tcp.           Build Tools",
  "12:00:00.103  Add        2   4 local.               _mcp._tcp.           Gone Server",
  "12:00:00.104  Add        2   4 local.               _mcp._tcp.           Docs Search",
  "12:00:01.000  Rmv        0   4 local.               _mcp._tcp.           Gone Server",
  "",
].join("\n");

test("browse lines: add, remove, spaces in names, duplicates across interfaces", () => {
  assert.deepEqual(parseDnsSdBrowseLine("12:00:00.101  Add        3   4 local.               _mcp._tcp.           Build Tools"), {
    action: "add",
    instance: "Build Tools",
    serviceType: "_mcp._tcp",
    domain: "local.",
  });
  assert.equal(parseDnsSdBrowseLine("Timestamp     A/R    Flags  if Domain  Service Type  Instance Name"), null);
  assert.equal(parseDnsSdBrowseLine("12:00:00.101  Add  3  4 local.  _http._tcp.  Printer"), null);
  const instances = collectDnsSdBrowseInstances(BROWSE_OUTPUT);
  assert.deepEqual(
    instances.map((event) => event.instance),
    ["Build Tools", "Docs Search"],
  );
});

test("lookup output: host, port and TXT with escapes; control characters removed", () => {
  const resolved = parseDnsSdLookupOutput(
    [
      "Lookup Build Tools._mcp._tcp.local.",
      "12:00:00.000  ...STARTING...",
      "12:00:00.200  Build\\032Tools._mcp._tcp.local. can be reached at studio.local.:8931 (interface 4) Flags: 1",
      " path=/mcp name=Build\\ Tools\\007 scheme=https junk",
      "12:00:00.300  Build\\032Tools._mcp._tcp.local. can be reached at other.local.:1 (interface 14)",
    ].join("\n"),
  );
  assert.deepEqual(resolved, {
    host: "studio.local",
    port: 8931,
    txt: { path: "/mcp", name: "Build Tools", scheme: "https", junk: "" },
  });
  assert.equal(parseDnsSdLookupOutput("nothing here"), null);
  assert.deepEqual(parseDnsSdTxtLine(" __proto__=x a=1 a=2"), { a: "1" });
});

const FAKE_DNS_SD = String.raw`#!/bin/sh
# A fake dns-sd for tests: prints what the real tool prints, then keeps running like it.
mode="$1"; name="$2"
say() { printf '%s\n' "$1"; }
if [ "$mode" = "-B" ] && [ "$name" = "_mcp._tcp" ]; then
  say "Browsing for _mcp._tcp"
  say "Timestamp     A/R    Flags  if Domain               Service Type         Instance Name"
  say "12:00:00.101  Add        3   4 local.               _mcp._tcp.           Build Tools"
  say "12:00:00.102  Add        3  14 local.               _mcp._tcp.           Build Tools"
  say "12:00:00.103  Add        3   4 local.               _mcp._tcp.           Hangs Forever"
  say "12:00:00.104  Add        2   4 local.               _mcp._tcp.           Bad Host"
elif [ "$mode" = "-B" ]; then
  say "Browsing for $name"
  say "12:00:00.105  Add        2   4 local.               _mcp-sse._tcp.       Legacy Events"
elif [ "$mode" = "-L" ] && [ "$name" = "Build Tools" ]; then
  say "12:00:00.200  Build\\032Tools._mcp._tcp.local. can be reached at $(hostname -s).local.:8931 (interface 4)"
  say ' path=/tools name=Build\ Tools token=do-not-use'
elif [ "$mode" = "-L" ] && [ "$name" = "Legacy Events" ]; then
  say "12:00:00.200  Legacy\\032Events._mcp-sse._tcp.local. can be reached at nas.local.:9000 (interface 4)"
  say " "
elif [ "$mode" = "-L" ] && [ "$name" = "Bad Host" ]; then
  say "12:00:00.200  Bad\\032Host._mcp._tcp.local. can be reached at bad/host.local.:80 (interface 4)"
  say " path=/mcp"
fi
exec sleep 30
`;

async function withFakeDnsSd(run: (path: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-dnssd-"));
  const path = join(dir, "dns-sd");
  await writeFile(path, FAKE_DNS_SD, "utf8");
  await chmod(path, 0o755);
  try {
    await run(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function waitFor(check: () => boolean, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("browser: real child processes, bounded, killed, duplicates merged, unresolved counted", async () => {
  await withFakeDnsSd(async (dnsSdPath) => {
    const { hostname } = await import("node:os");
    const short = hostname().split(".")[0] as string;
    const browser = new McpBonjourBrowser({
      dnsSdPath,
      browseMs: 400,
      resolveMs: 400,
      // Build Tools announces this Mac's name and resolves to one of its addresses; nas.local does not.
      resolveAddresses: async (host) => (host.toLowerCase() === `${short.toLowerCase()}.local` ? ["192.0.2.7"] : ["198.51.100.9"]),
      ownAddresses: () => ["192.0.2.7", "fe80::1%en0"],
    });
    const started = Date.now();
    const [result, second] = await Promise.all([browser.browse(), browser.browse()]);
    const elapsed = Date.now() - started;
    assert.equal(second, result, "a request while one runs shares it");
    assert.ok(elapsed < 3_000, `bounded (${elapsed} ms)`);
    assert.equal(result.error, undefined);
    assert.deepEqual(
      result.servers.map((server) => [server.displayName, server.url, server.transport, server.local]),
      [
        ["Build Tools", `http://${short.toLowerCase()}.local:8931/tools`, "http", true],
        ["Legacy Events", "http://nas.local:9000/sse", "sse", false],
      ],
    );
    // "Hangs Forever" never answers, "Bad Host" has an invalid host name.
    assert.equal(result.unresolved, 2);
    assert.equal(result.truncated, false);
    await waitFor(() => browser.activeProcessCount === 0, 3_000);

    // The draft carries name, transport and URL only; never a TXT value such as a token.
    const draft = mcpBonjourServerDraft(result.servers[0]!);
    assert.deepEqual(draft, {
      key: "bonjour:_mcp._tcp/Build Tools",
      label: "Build Tools",
      name: "build-tools",
      type: "http",
      url: `http://${short.toLowerCase()}.local:8931/tools`,
      requiredInputs: [],
      secretInputs: [],
    });
    assert.ok(!JSON.stringify(draft).includes("do-not-use"));
    browser.dispose();
  });
});

test("browser: dispose kills running dns-sd processes", async () => {
  await withFakeDnsSd(async (dnsSdPath) => {
    const browser = new McpBonjourBrowser({ dnsSdPath, browseMs: 5_000, resolveMs: 5_000 });
    const pending = browser.browse();
    await waitFor(() => browser.activeProcessCount === 2, 3_000);
    browser.dispose();
    await pending;
    await waitFor(() => browser.activeProcessCount === 0, 3_000);
  });
});

test("browser: dns-sd missing is reported, not thrown", async () => {
  const browser = new McpBonjourBrowser({ dnsSdPath: join(tmpdir(), "orvlet-no-such-dns-sd") });
  const result = await browser.browse();
  assert.deepEqual(result.servers, []);
  assert.equal(result.error, "Bonjour discovery is not available on this Mac (dns-sd was not found).");
});

test("'this Mac' comes from resolved addresses, never from the announced name", async () => {
  const { isOwnAddress, buildMcpBonjourServer } = await import("../packages/shared/src/mcp-bonjour.ts");
  assert.equal(isOwnAddress("127.0.0.1", []), true);
  assert.equal(isOwnAddress("::1", []), true);
  assert.equal(isOwnAddress("::ffff:192.0.2.7", ["192.0.2.7"]), true);
  assert.equal(isOwnAddress("198.51.100.9", ["192.0.2.7"]), false);
  await withFakeDnsSd(async (dnsSdPath) => {
    const { hostname } = await import("node:os");
    const short = hostname().split(".")[0] as string;
    // A device that announces this Mac's name but resolves elsewhere is not "this Mac".
    const browser = new McpBonjourBrowser({ dnsSdPath, browseMs: 400, resolveMs: 400, resolveAddresses: async () => ["198.51.100.9"], ownAddresses: () => ["192.0.2.7"] });
    const result = await browser.browse();
    assert.equal(result.servers.find((server) => server.host.toLowerCase() === `${short.toLowerCase()}.local`)?.local, false);
    browser.dispose();
  });
  assert.equal(buildMcpBonjourServer({ event: { action: "add", instance: "x", serviceType: "_mcp._tcp", domain: "local." }, resolved: { host: "localhost", port: 1, txt: {} }, local: false })?.local, false);
});
