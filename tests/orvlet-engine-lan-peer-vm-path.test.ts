// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// The VM peer's path to a LAN share (tests/fixtures/lan-peer-vm-path.ts; ledger row 476). The route
// tables are the ones a colima `--network-address` VM (profile wf476, 2026-10-14) printed from a
// container on its host network: before the host route, its packets to this Mac's en0 address leave
// through lima's user-mode NAT (192.168.5.2), which relays them from this Mac itself.
import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyPeerPath,
  httpsListenerAnswers,
  parseProcNetRoute,
  ROUTED_HTTPS_MEANING,
  routedHttpsEvidence,
  selectRoute,
  VM_PEER_LABEL,
  VM_PEER_NOT_EVIDENCE_OF,
} from "./fixtures/lan-peer-vm-path.ts";

const HEADER = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT";
const VM_ROUTES = [
  HEADER,
  "eth0\t00000000\t0205A8C0\t0003\t0\t0\t200\t00000000\t0\t0\t0",
  "col0\t00000000\t0140A8C0\t0003\t0\t0\t300\t00000000\t0\t0\t0",
  "docker0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0",
  "eth0\t0005A8C0\t00000000\t0001\t0\t0\t200\t00FFFFFF\t0\t0\t0",
  "eth0\t0205A8C0\t00000000\t0005\t0\t0\t200\tFFFFFFFF\t0\t0\t0",
  "col0\t0040A8C0\t00000000\t0001\t0\t0\t300\t00FFFFFF\t0\t0\t0",
  "col0\t0140A8C0\t00000000\t0005\t0\t0\t300\tFFFFFFFF\t0\t0\t0",
].join("\n");
/** The same VM after `ip route replace 192.168.4.50/32 via 192.168.64.1 dev col0`. */
const VM_ROUTES_WITH_HOST_ROUTE = `${VM_ROUTES}\ncol0\t3204A8C0\t0140A8C0\t0007\t0\t0\t0\tFFFFFFFF\t0\t0\t0`;
const VM_ADDRESSES = [
  { iface: "eth0", address: "192.168.5.9", netmask: "255.255.255.0" },
  { iface: "col0", address: "192.168.64.9", netmask: "255.255.255.0" },
];
const MAC = new Set(["127.0.0.1", "192.168.4.50", "192.168.64.1"]);

test("parses /proc/net/route rows in host byte order and keeps only routes that are up", () => {
  const routes = parseProcNetRoute(`${VM_ROUTES}\neth1\t00000000\t0101A8C0\t0002\t0\t0\t0\t00000000\t0\t0\t0`);
  assert.equal(routes.length, 7, "the route without RTF_UP is dropped");
  assert.deepEqual(routes[0], { iface: "eth0", destination: "0.0.0.0", gateway: "192.168.5.2", mask: "0.0.0.0", metric: 200 });
  assert.deepEqual(routes[5], { iface: "col0", destination: "192.168.64.0", gateway: "0.0.0.0", mask: "255.255.255.0", metric: 300 });
  assert.throws(() => parseProcNetRoute("Iface\tGateway\neth0\t00000000"), /no Destination column/u);
});

test("route selection prefers the longest prefix, then the lowest metric", () => {
  const routes = parseProcNetRoute(VM_ROUTES);
  assert.equal(selectRoute(routes, "192.168.4.50")?.gateway, "192.168.5.2", "default via user-mode NAT (metric 200) beats col0 (300)");
  assert.equal(selectRoute(routes, "192.168.64.1")?.iface, "col0");
  assert.equal(selectRoute(parseProcNetRoute(VM_ROUTES_WITH_HOST_ROUTE), "192.168.4.50")?.gateway, "192.168.64.1");
});

test("regression (verifier defect 1): the en0 address over the VM's default NAT route needs a host route, which the test plans itself", () => {
  const path = classifyPeerPath({ routes: parseProcNetRoute(VM_ROUTES), peerAddresses: VM_ADDRESSES, shareAddress: "192.168.4.50", macAddresses: MAC });
  assert.deepEqual(path, {
    kind: "needs-route",
    current: { iface: "eth0", gateway: "192.168.5.2" },
    add: { destination: "192.168.4.50/32", via: "192.168.64.1", iface: "col0" },
  });
  const after = classifyPeerPath({
    routes: parseProcNetRoute(VM_ROUTES_WITH_HOST_ROUTE),
    peerAddresses: VM_ADDRESSES,
    shareAddress: "192.168.4.50",
    macAddresses: MAC,
  });
  assert.deepEqual(after, { kind: "routed", iface: "col0", gateway: "192.168.64.1" });
});

test("the bridge address is direct; an address that is not this Mac's, or a VM with no link to this Mac, is refused", () => {
  const routes = parseProcNetRoute(VM_ROUTES);
  assert.deepEqual(classifyPeerPath({ routes, peerAddresses: VM_ADDRESSES, shareAddress: "192.168.64.1", macAddresses: MAC }), { kind: "direct", iface: "col0" });
  assert.equal(classifyPeerPath({ routes, peerAddresses: VM_ADDRESSES, shareAddress: "192.168.4.99", macAddresses: MAC }).kind, "unreachable");
  const natOnly = classifyPeerPath({ routes, peerAddresses: [VM_ADDRESSES[0]!], shareAddress: "192.168.4.50", macAddresses: MAC });
  assert.equal(natOnly.kind, "unreachable");
  assert.match((natOnly as { reason: string }).reason, /NAT relay/u);
});

test("regression (verifier defect 3): an HTTPS share is expected to answer only a direct path, because its listener is interface-scoped", () => {
  assert.equal(httpsListenerAnswers({ kind: "direct", iface: "col0" }), true);
  assert.equal(httpsListenerAnswers({ kind: "routed", iface: "col0", gateway: "192.168.64.1" }), false);
});

test("regression (verifier defect 2): VM evidence is labelled as a VM on the same Mac, never as a second device on the LAN", () => {
  assert.equal(VM_PEER_LABEL, "VM on the same Mac");
  assert.doesNotMatch(VM_PEER_LABEL, /second device|LAN/iu);
  assert.match(VM_PEER_NOT_EVIDENCE_OF, /second device on the owner's LAN/u);
});

test("regression (verifier round 3, minor): a routed-path HTTPS check is recorded as an explanation, never as HTTPS working from a physical device", () => {
  const entry = routedHttpsEvidence({
    baseUrl: "https://192.168.4.50:49713/v1",
    port: 49713,
    observed: { fromThisMac: "connected", fromVm: { refused: false, outcome: "timeout" } },
  });
  assert.equal(entry.result, "explanation");
  assert.equal(entry.peer, "VM on the same Mac");
  assert.equal(entry.meaning, ROUTED_HTTPS_MEANING);
  assert.match(ROUTED_HTTPS_MEANING, /^explains the interface-scoped HTTPS listener/u);
  assert.match(ROUTED_HTTPS_MEANING, /not evidence that HTTPS works from a physical device/u);
  assert.match(ROUTED_HTTPS_MEANING, /remains unobserved/u);
  assert.doesNotMatch(JSON.stringify(entry), /"(passed|pass|ok)"\s*:\s*true|second device on the LAN passed/iu);
  assert.deepEqual(entry.routedInterfaceScoped, { fromThisMac: "connected", fromVm: { refused: false, outcome: "timeout" } });
});
