// specs/orvlet-engine-lan-sharing.md, "Network peer and second-device check (ledger row 534)",
// "Result and exit status". Regression tests for verifier report wf-r534-g1: the owner-present
// check passed (exit 0, "PASS") on any two accepted requests from another address, with no chat
// completion, and for a VM peer off the serving subnet. No engine or model is needed.
import assert from "node:assert/strict";
import test from "node:test";
import {
  assessSecondDevice,
  isWifiOrEthernetInterface,
  parseLanRequestEntries,
  peerRequests,
  sameSubnet,
  type LanRequestEntry,
  type SecondDeviceEvidence,
} from "./fixtures/orvlet-engine-lan-second-device-assess.ts";

const OWN = new Set(["127.0.0.1", "192.168.4.50", "192.168.64.1"]);
const models = (client: string, status = 200): LanRequestEntry => ({ client, method: "GET", route: "/v1/models", status });
const chat = (client: string, status = 200): LanRequestEntry => ({ client, method: "POST", route: "/v1/chat/completions", status });

/** A physical device on the Mac's Wi-Fi (en0, 192.168.4.0/22) that did both steps and was seen by the probe. */
const physical: SecondDeviceEvidence = {
  servingAddress: "192.168.4.50",
  servingInterface: { name: "en0", netmask: "255.255.252.0" },
  entries: [models("192.168.5.20"), chat("192.168.5.20")],
  ownAddresses: OWN,
  interrupted: false,
  stoppedEnabled: false,
  listeningAfterStop: false,
  probeBound: true,
  probeRemotes: ["192.168.5.20"],
};

test("a same-subnet Wi-Fi/Ethernet peer with a models list, a chat completion and the after-Stop probe passes", () => {
  const assessment = assessSecondDevice(physical);
  assert.equal(assessment.result, "PASS", assessment.reasons.join("; "));
  assert.equal(assessment.exitCode, 0);
  assert.deepEqual(assessment.reasons, []);
  assert.equal(assessment.peer?.address, "192.168.5.20");
  assert.equal(assessment.peer?.onServingSubnet, true);
  assert.equal(assessment.afterStopProbeSawPeer, true);
});

test("a VM peer off the serving subnet (vmnet to the Mac's Wi-Fi address) is PASS_NOT_SAME_LAN with a non-zero exit", () => {
  // The g1/g2 live case: colima VM 192.168.64.3 reaching 192.168.4.50 on en0.
  const vm = assessSecondDevice({ ...physical, entries: [models("192.168.64.3"), chat("192.168.64.3")], probeRemotes: ["192.168.64.3"] });
  assert.equal(vm.result, "PASS_NOT_SAME_LAN");
  assert.equal(vm.exitCode, 3);
  assert.notEqual(vm.exitCode, 0);
  assert.equal(vm.peer?.onServingSubnet, false);
  assert.ok(vm.reasons.some((reason) => /not on 192\.168\.4\.50's subnet/.test(reason)), vm.reasons.join("; "));
});

test("a VM peer on its own virtual bridge is on the serving subnet but still PASS_NOT_SAME_LAN", () => {
  const bridge = assessSecondDevice({
    ...physical,
    servingAddress: "192.168.64.1",
    servingInterface: { name: "bridge100", netmask: "255.255.255.0" },
    entries: [models("192.168.64.3"), chat("192.168.64.3")],
    probeRemotes: ["192.168.64.3"],
  });
  assert.equal(bridge.peer?.onServingSubnet, true);
  assert.equal(bridge.servingInterfaceIsWifiOrEthernet, false);
  assert.equal(bridge.result, "PASS_NOT_SAME_LAN");
  assert.equal(bridge.exitCode, 3);
  assert.ok(bridge.reasons.some((reason) => /bridge100, not a Wi-Fi or Ethernet interface/.test(reason)), bridge.reasons.join("; "));
  // A Tailscale/VPN tunnel is not the LAN either.
  const vpn = assessSecondDevice({ ...physical, servingAddress: "100.101.1.2", servingInterface: { name: "utun4", netmask: "255.255.255.255" } });
  assert.equal(vpn.result, "PASS_NOT_SAME_LAN");
});

test("an unknown serving interface never passes", () => {
  const unknown = assessSecondDevice({ ...physical, servingInterface: null });
  assert.equal(unknown.peer?.onServingSubnet, null);
  assert.equal(unknown.result, "PASS_NOT_SAME_LAN");
  assert.notEqual(unknown.exitCode, 0);
});

test("a peer that never asks for a chat completion does not qualify, however many requests it makes", () => {
  // The old rule: two accepted requests from another address passed.
  const onlyModels = assessSecondDevice({ ...physical, entries: [models("192.168.5.20"), models("192.168.5.20"), models("192.168.5.20")] });
  assert.equal(onlyModels.result, "INCOMPLETE");
  assert.equal(onlyModels.exitCode, 1);
  assert.equal(onlyModels.peer, null);
  assert.ok(onlyModels.reasons.some((reason) => /0 chat completions answered 200/.test(reason)), onlyModels.reasons.join("; "));
  const onlyChat = assessSecondDevice({ ...physical, entries: [chat("192.168.5.20"), chat("192.168.5.20")] });
  assert.equal(onlyChat.result, "INCOMPLETE");
});

test("a failed chat completion, a wrong method or a different route does not count", () => {
  for (const entries of [
    [models("192.168.5.20"), chat("192.168.5.20", 500)],
    [models("192.168.5.20", 404), chat("192.168.5.20")],
    [models("192.168.5.20"), { client: "192.168.5.20", method: "GET", route: "/v1/chat/completions", status: 200 }],
    [models("192.168.5.20"), { client: "192.168.5.20", method: "POST", route: "/v1/completions", status: 200 }],
  ]) {
    const assessment = assessSecondDevice({ ...physical, entries });
    assert.equal(assessment.result, "INCOMPLETE", JSON.stringify(entries));
    assert.equal(assessment.exitCode, 1);
  }
});

test("the two steps must come from the same address, and this Mac's own requests never count", () => {
  const split = assessSecondDevice({ ...physical, entries: [models("192.168.5.20"), chat("192.168.5.21")], probeRemotes: ["192.168.5.20", "192.168.5.21"] });
  assert.equal(split.result, "INCOMPLETE");
  const fromThisMac = assessSecondDevice({ ...physical, entries: [models("192.168.4.50"), chat("192.168.4.50"), models("127.0.0.1"), chat("127.0.0.1")] });
  assert.equal(fromThisMac.result, "NO_PEER");
  assert.equal(fromThisMac.exitCode, 1);
  assert.deepEqual(fromThisMac.peers, []);
});

test("after Stop: still listening, still enabled, or a probe that did not see the peer fails", () => {
  assert.equal(assessSecondDevice({ ...physical, listeningAfterStop: true }).result, "FAIL_AFTER_STOP");
  assert.equal(assessSecondDevice({ ...physical, stoppedEnabled: true }).result, "FAIL_AFTER_STOP");
  const unbound = assessSecondDevice({ ...physical, probeBound: false, probeRemotes: [] });
  assert.equal(unbound.result, "FAIL_AFTER_STOP");
  assert.ok(unbound.reasons.some((reason) => /could not bind/.test(reason)));
  const other = assessSecondDevice({ ...physical, probeRemotes: ["192.168.4.50"] });
  assert.equal(other.result, "FAIL_AFTER_STOP");
  assert.equal(other.exitCode, 1);
  assert.ok(other.reasons.some((reason) => /did not see 192\.168\.5\.20/.test(reason)), other.reasons.join("; "));
});

test("Ctrl-C before a qualifying peer is INTERRUPTED with exit 130", () => {
  const assessment = assessSecondDevice({ ...physical, entries: [models("192.168.5.20")], interrupted: true });
  assert.equal(assessment.result, "INTERRUPTED");
  assert.equal(assessment.exitCode, 130);
});

test("a same-subnet peer is chosen over an off-subnet one when both qualified", () => {
  const both = assessSecondDevice({
    ...physical,
    entries: [models("192.168.64.3"), chat("192.168.64.3"), models("192.168.5.20"), chat("192.168.5.20")],
    probeRemotes: ["192.168.5.20"],
  });
  assert.equal(both.result, "PASS");
  assert.equal(both.peer?.address, "192.168.5.20");
});

test("engine log parsing keeps only lan.request entries with typed fields", () => {
  const text = [
    JSON.stringify({ time: "2026-10-14T10:00:00Z", level: "info", event: "lan.started", fields: { address: "192.168.4.50", port: 47832 } }),
    JSON.stringify({ time: "2026-10-14T10:00:01Z", level: "warn", event: "lan.refused", fields: { client: "192.168.5.20", status: 401, reason: "key" } }),
    JSON.stringify({
      time: "2026-10-14T10:00:02Z",
      level: "info",
      event: "lan.request",
      fields: { client: "192.168.5.20", method: "GET", route: "/v1/models", status: 200, durationMs: 1.5 },
    }),
    "not json",
    JSON.stringify({ time: "2026-10-14T10:00:03Z", level: "info", event: "lan.request", fields: { client: "192.168.5.20", method: "POST" } }),
    JSON.stringify({
      time: "2026-10-14T10:00:04Z",
      level: "info",
      event: "apikeys.request",
      fields: { client: "192.168.5.20", method: "POST", route: "/v1/chat/completions", status: 200 },
    }),
    JSON.stringify({
      time: "2026-10-14T10:00:05Z",
      level: "info",
      event: "lan.request",
      fields: { client: "192.168.5.20", method: "POST", route: "/v1/chat/completions", status: 200, durationMs: 900 },
    }),
    "",
  ].join("\n");
  const entries = parseLanRequestEntries(text);
  assert.deepEqual(entries, [models("192.168.5.20"), chat("192.168.5.20")]);
  assert.deepEqual(peerRequests(entries, OWN), [{ address: "192.168.5.20", models: 1, chat: 1, served: 2 }]);
});

test("subnet and interface helpers", () => {
  assert.equal(sameSubnet("192.168.5.20", "192.168.4.50", "255.255.252.0"), true);
  assert.equal(sameSubnet("192.168.64.3", "192.168.4.50", "255.255.252.0"), false);
  assert.equal(sameSubnet("192.168.8.1", "192.168.4.50", "255.255.252.0"), false);
  for (const name of ["en0", "en1", "en12"]) assert.equal(isWifiOrEthernetInterface(name), true, name);
  for (const name of ["bridge0", "bridge100", "utun3", "vmenet0", "lo0", "awdl0", "llw0", "anpi0", "", null]) {
    assert.equal(isWifiOrEthernetInterface(name), false, String(name));
  }
});
