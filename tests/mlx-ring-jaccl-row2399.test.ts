// Row 2399: the group file can select ring or JACCL, Settings refuses an incomplete JACCL group, and
// the plan preview states the real RDMA requirement. No group is formed here; the second-Mac proof
// stays an owner run.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  describeMlxRingPlanPreview,
  mlxRingGroupFileSchema,
  mlxRingGroupProblem,
} from "../packages/shared/src/orvlet-engine-mlx-ring.ts";
import { inspectMlxRingFiles } from "../packages/desktop/src/main/mlxRing/mlxRingInspection.row1187.ts";

const ranks = [
  { host: "192.168.1.10", port: 47101 },
  { host: "192.168.1.11", port: 47102 },
];

test("a JACCL group needs its devices matrix and a private coordinator; the ring stays valid", () => {
  const ring = mlxRingGroupFileSchema.parse({ groupID: "pair", ranks });
  assert.equal(mlxRingGroupProblem(ring), null);
  const jaccl = mlxRingGroupFileSchema.parse({
    groupID: "pair", ranks, backend: "jaccl",
    jaccl: { devicesFile: "/Users/me/devices.json", coordinator: "192.168.1.10:50000" },
  });
  assert.equal(mlxRingGroupProblem(jaccl), null);
  assert.match(describeMlxRingPlanPreview(jaccl), /JACCL RDMA.*Thunderbolt 5.*RDMA in Recovery/u);
  assert.match(describeMlxRingPlanPreview(ring), /authenticated TLS ring/u);
  assert.match(mlxRingGroupProblem({ ...jaccl, jaccl: undefined }) ?? "", /needs "jaccl"/u);
  assert.match(mlxRingGroupProblem({ ...ring, jaccl: jaccl.jaccl }) ?? "", /need "backend": "jaccl"/u);
  assert.match(mlxRingGroupProblem({ ...jaccl, jaccl: { ...jaccl.jaccl!, coordinator: "8.8.8.8:50000" } }) ?? "",
    /private, link-local or Tailscale/u);
  assert.match(mlxRingGroupProblem({ ...jaccl, jaccl: { ...jaccl.jaccl!, coordinator: "192.168.1.10:80" } }) ?? "",
    /port of 1024 or more/u);
});

test("Settings projects a JACCL group without pretending its RDMA link was inspected", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mlx-ring-jaccl-"));
  try {
    const groupFile = join(directory, "group.json");
    const devicesFile = join(directory, "devices.json");
    await writeFile(devicesFile, JSON.stringify([[null, "rdma_en1"], ["rdma_en0", null]]));
    await writeFile(groupFile, JSON.stringify({
      groupID: "pair", ranks, backend: "jaccl",
      jaccl: { devicesFile, coordinator: "192.168.1.10:50000" },
    }));
    const inspected = await inspectMlxRingFiles({ groupFilePath: groupFile });
    assert.equal(inspected.group?.backend, "jaccl");
    assert.equal(inspected.group?.jacclDevicesFile, devicesFile);
    assert.equal(inspected.group?.jacclCoordinator, "192.168.1.10:50000");
    assert.equal(inspected.linkWarnings, undefined, "endpoint link warnings do not describe a JACCL devices link");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
