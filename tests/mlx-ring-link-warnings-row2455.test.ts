import assert from "node:assert/strict";
import test from "node:test";
import { mlxRingLinkWarnings } from "../packages/shared/src/orvlet-engine-mlx-ring.ts";

test("a self-assigned Thunderbolt Bridge address is warned about, a configured one is not", () => {
  const warned = mlxRingLinkWarnings([{ rank: 0, host: "169.254.10.2" }, { rank: 1, host: "169.254.10.3" }]);
  assert.equal(warned.length, 1);
  assert.match(warned[0]!, /Rank 0, 1 use a self-assigned/u);
  assert.deepEqual(mlxRingLinkWarnings([{ rank: 0, host: "192.168.77.1" }, { rank: 1, host: "192.168.77.2" }]), []);
});

test("a rank on this Mac's Wi-Fi interface is warned about; the same address on another interface is not", () => {
  const ranks = [{ rank: 0, host: "10.0.0.5" }, { rank: 1, host: "10.0.0.6" }];
  const wifi = mlxRingLinkWarnings(ranks, [{ name: "en0", address: "10.0.0.5", kind: "wifi" }]);
  assert.equal(wifi.length, 1);
  assert.match(wifi[0]!, /Rank 0 \(10\.0\.0\.5\) is on this Mac's Wi-Fi \(en0\)/u);
  assert.deepEqual(mlxRingLinkWarnings(ranks, [{ name: "bridge0", address: "10.0.0.5", kind: "thunderbolt-bridge" }]), []);
});
