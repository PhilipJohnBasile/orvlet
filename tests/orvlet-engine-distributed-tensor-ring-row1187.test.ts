import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

/**
 * Row 1187 (Apple MLX "Authenticated MLX ring collectives between Engine processes"): the dependency
 * and source contract from specs/orvlet-engine-distributed-thunderbolt-v153-row-1187.md.
 *
 * The pinned MLX Swift 0.32.3 runtime compiles the TCP ring backend. Exactly one Engine source,
 * DistributedMLXRingRow1187.swift, forms a group and moves tensors; it forms the group strictly from
 * an explicit configuration, keeps raw ring sockets on 127.0.0.1 behind a TLS PSK tunnel, proves the
 * pairing key inside the ring, and never falls back to a group of one. The two-process runs and the
 * owner-run two-Mac gate are separate; these checks keep the source claim honest.
 */
const root = join(import.meta.dirname, "..");
const enginePackage = join(root, "packages/desktop/native/orvlet-engine");
const manifest = readFileSync(join(enginePackage, "Package.swift"), "utf8");
const resolved = JSON.parse(readFileSync(join(enginePackage, "Package.resolved"), "utf8")) as {
  pins: { identity: string; state: { revision: string; version?: string } }[];
};
const spec = readFileSync(join(root, "specs/orvlet-engine-distributed-thunderbolt-v153-row-1187.md"), "utf8");
const ringSourcePath = join(enginePackage, "Sources/OrvletEngine/DistributedMLXRingRow1187.swift");
const ringSource = readFileSync(ringSourcePath, "utf8");

const excludedDistributedBackendSources = [
  "mlx/mlx/distributed/ring/no_ring.cpp",
  "mlx/mlx/distributed/jaccl/jaccl.cpp",
  "mlx/mlx/distributed/mpi/mpi.cpp",
  "mlx/mlx/distributed/nccl/nccl.cpp",
];

const compiledRingBackendSources = [
  "mlx/mlx/distributed/ring/ring.cpp",
  "mlx-c/mlx/c/distributed.cpp",
  "mlx-c/mlx/c/distributed_group.cpp",
];

function swiftSources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".swift"))
    .map((entry) => join(entry.parentPath, entry.name));
}

test("the Engine pins the exact MLX Swift runtime the distributed spec reasons about", () => {
  // Since the owner-approved 2026-10-29 MLX v0.32.4 bump mlx-swift is pinned by revision.
  assert.match(manifest, /url: "https:\/\/github\.com\/ml-explore\/mlx-swift", revision: "dbce77f5973f9ac9a4039b18e437e9b6c35f8873"/);
  const pin = resolved.pins.find((entry) => entry.identity === "mlx-swift");
  assert.ok(pin, "Package.resolved pins mlx-swift");
  assert.equal(pin.state.version, undefined);
  assert.equal(pin.state.revision, "dbce77f5973f9ac9a4039b18e437e9b6c35f8873");
  // The distributed API ships inside the MLX product; no separate product is linked.
  assert.doesNotMatch(manifest, /product\(name: "MLXDistributed"/);
});

test("the checked-out MLX Swift runtime compiles only the ring backend when it is present", (t) => {
  const vendored =
    process.env.ORVLET_MLX_SWIFT_CHECKOUT_MANIFEST ??
    join(enginePackage, ".build/checkouts/mlx-swift/Package.swift");
  if (!existsSync(vendored)) {
    t.skip("mlx-swift checkout is not present; the pin check above still applies");
    return;
  }
  const text = readFileSync(vendored, "utf8");
  const cmlxStart = text.indexOf('name: "Cmlx"');
  assert.ok(cmlxStart >= 0, "Cmlx target declared");
  const cmlxExclude = text.slice(cmlxStart, text.indexOf("cSettings", cmlxStart));
  for (const source of excludedDistributedBackendSources)
    assert.ok(cmlxExclude.includes(`"${source}"`), `${source} is excluded from the Cmlx build`);
  for (const source of compiledRingBackendSources)
    assert.ok(!cmlxExclude.includes(`"${source}"`), `${source} is compiled into the Cmlx build`);
});

test("exactly one Engine source forms a group, and tensors move only over a group it formed", () => {
  const sources = swiftSources(join(enginePackage, "Sources"));
  const forming = [/MLXDistributed\.initialize/, /mlx_distributed_/, /\bMLX_HOSTFILE\b/];
  const owners = sources.filter((file) => forming.some((pattern) => pattern.test(readFileSync(file, "utf8"))));
  assert.deepEqual(owners, [ringSourcePath]);
  // The ring API server and row 1633's tensor-parallel commands use the group the owner forms
  // (specs/orvlet-engine-distributed-thunderbolt-v153-row-1187.md).
  const consumers = [
    "DistributedMLXRingRow1187.swift",
    "DistributedMLXRingServeRow1187.swift",
    "DistributedMLXTensorParallelRow1633.swift",
    "DistributedMLXTensorParallelServeRow1633.swift",
  ].map((name) => join(enginePackage, "Sources/OrvletEngine", name));
  const moving = sources.filter((file) => /\bMLXDistributed\b/.test(readFileSync(file, "utf8"))).sort();
  assert.deepEqual(moving, [...consumers].sort());
  for (const file of consumers.slice(1)) {
    assert.match(readFileSync(file, "utf8"), /DistributedMLXRingGroupRow1187\.form\(/, file);
  }
});

test("the ring is strict, explicit and authenticated, with no singleton fallback", () => {
  assert.match(ringSource, /var mlxBackend: MLXDistributed\.Backend \{ isJACCL \? \.jaccl : \.ring \}/);
  assert.match(ringSource, /MLXDistributed\.initialize\(backend: backend, strict: true\)/);
  assert.doesNotMatch(ringSource, /strict: false/);
  assert.doesNotMatch(ringSource, /initialize\(\)/);
  // The group comes from a user-written file; discovery/Bonjour never forms one.
  assert.match(ringSource, /static func load\(path: String\b/);
  assert.doesNotMatch(ringSource, /NWBrowser|Bonjour|NetService/);
  // Raw ring sockets are loopback only; the network-facing listener is TLS 1.2 PSK.
  assert.match(ringSource, /entries\[rank\] = \["127\.0\.0\.1:\\\(rawPort\)"\]/);
  assert.match(ringSource, /TLS_PSK_WITH_AES_256_GCM_SHA384/);
  assert.match(ringSource, /NWConnection\(host: "127\.0\.0\.1", port: NWEndpoint\.Port\(rawValue: rawPort\)!, using: \.tcp\)/);
  // Separate HKDF keys for TLS and for the in-ring HMAC binding proof over fresh nonces.
  assert.match(ringSource, /HKDF<SHA256>\.deriveKey/);
  assert.match(ringSource, /HMAC<SHA256>\.authenticationCode/);
  assert.match(ringSource, /randomBytes\(32\)/);
  // Rank, model and placement agreement; mismatches abort every rank.
  assert.match(ringSource, /code: "rank_mismatch"/);
  assert.match(ringSource, /code: "config_mismatch"/);
  assert.match(ringSource, /code: "peer_lost"/);
  // The pairing secret is read from a file, never from an argument, and is never written out.
  assert.match(ringSource, /DistributedMLXRingSecretFile\.read\(path: pskFile/);
  assert.match(ringSource, /try checkOwnerOnly\(path: path\)\s+return try DistributedPipelineCredentialFile\.read\(path: path/);
  assert.doesNotMatch(ringSource, /invitationKey/);
});

test("stage ranks never receive prompt text", () => {
  assert.match(ringSource, /Only rank 0 takes a prompt\./);
  assert.match(ringSource, /Other ranks never see prompt text or tokens\./);
});

test("the row 1187 spec keeps the physical multi-Mac gate unqualified until it is run", () => {
  assert.match(spec, /## Current qualification/);
  assert.match(spec, /No dependency resolution, single-host collective fixture, simulated multi-rank test, or green source suite qualifies the physical multi-Mac inference gate\./);
  assert.match(spec, /two-Mac Thunderbolt acceptance has not been run/);
});
