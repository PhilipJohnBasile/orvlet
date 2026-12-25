// Real-network acceptance for the Host-managed Node/Python runtimes (parity row 1019).
// Uses the real service with its default fetch, tar extraction and executable probe against the
// pinned official archives, in a disposable Orvlet data root. Usage:
//   node --import tsx scripts/verify-managed-runtimes-real.mts <receipt-dir>
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readlink, rm, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createWorkspaceDependenciesManagedRuntimeService } from "../packages/services/src/workspace-dependencies/service.js";
import { managedRuntimeArtifacts, managedRuntimePlatform } from "../packages/services/src/workspace-dependencies/manifest.js";
import { managedRuntimeBinDirectories, prependPathEntries } from "../packages/services/src/runtime-tools/runtimeToolResolver.js";

const exec = promisify(execFile);
const receiptDir = process.argv[2];
assert(receiptDir, "receipt directory argument required");
const log: Array<Record<string, unknown>> = [];
const step = (name: string, data: Record<string, unknown> = {}) => {
  log.push({ at: new Date().toISOString(), step: name, ...data });
  console.log(name, JSON.stringify(data));
};

const dataRoot = await mkdtemp(join(tmpdir(), "orvlet-row1019-"));
const make = (extra: Record<string, unknown> = {}) =>
  createWorkspaceDependenciesManagedRuntimeService({ dataRoot: () => dataRoot, ...extra });
const platform = managedRuntimePlatform();
assert(platform, "unsupported platform");
step("start", { platform, dataRoot });

// 1. Status before install.
let svc = make();
const s0 = await svc.getStatus();
assert(s0.supported && s0.runtimes.every((r) => !r.healthy && r.installedVersion === null));
step("status-empty", { runtimes: s0.runtimes.map((r) => [r.id, r.installedVersion]) });

// 2. Checksum refusal against the real network: corrupt the pinned digest.
const bad = make({
  manifest: (p: never) => managedRuntimeArtifacts(p).map((a) => (a.runtime === "node" ? { ...a, sha256: "0".repeat(64) } : a)),
});
await assert.rejects(bad.install(), (e: Error) => { step("checksum-refused", { message: e.message }); return /checksum|digest|SHA|match/i.test(e.message); });
const afterBad = await make().getStatus();
assert(afterBad.runtimes.every((r) => !r.healthy));
const rootEntries = await readdir(join(dataRoot, "workspace-dependencies", "managed-runtimes")).catch(() => []);
assert(!rootEntries.some((n) => n.startsWith(".staging-")), `staging leaked: ${rootEntries}`);
step("after-refusal-clean", { rootEntries });

// 3. Real install.
const t0 = Date.now();
const installed = await svc.install();
assert(installed.runtimes.every((r) => r.healthy), JSON.stringify(installed));
step("installed", { ms: Date.now() - t0, runtimes: installed.runtimes.map((r) => [r.id, r.installedVersion, r.healthy]) });
const root = join(dataRoot, "workspace-dependencies", "managed-runtimes");
const target = await readlink(join(root, "current"));
step("current-link", { target });

// 4. Restart: a brand-new service instance and resolver see the same install; PATH precedes ambient.
svc = make();
const s1 = await svc.getStatus();
assert(s1.runtimes.every((r) => r.healthy));
const dirs = managedRuntimeBinDirectories(dataRoot);
const path = prependPathEntries(process.env.PATH, dirs);
assert(path.startsWith(dirs[0]));
const env = { ...process.env, PATH: path };
const [nodeV, pyV, which] = await Promise.all([
  exec("node", ["--version"], { env }),
  exec("python", ["--version"], { env }),
  exec("/bin/sh", ["-c", "command -v node; command -v python"], { env }),
]);
assert.match(nodeV.stdout, /^v24\.21\.0/);
assert.match(pyV.stdout, /^Python 3\.12\.14/);
assert(which.stdout.split("\n")[0].startsWith(join(root, "current")));
step("restart-path", { node: nodeV.stdout.trim(), python: pyV.stdout.trim(), resolved: which.stdout.trim().split("\n").map((p) => p.replace(dataRoot, "<root>")) });

// 5. Idempotent re-install.
const again = await svc.install();
assert.equal(await readlink(join(root, "current")), target);
step("reinstall-noop", { sameTarget: true, healthy: again.runtimes.every((r) => r.healthy) });

// 6. Simultaneous reset race from two independent service instances (separate lock owners).
const a = make(), b = make();
const results = await Promise.allSettled([a.reset(), b.reset()]);
step("reset-race", { results: results.map((r) => r.status) });
assert(results.every((r) => r.status === "fulfilled"));
const afterReset = await make().getStatus();
assert(afterReset.runtimes.every((r) => !r.healthy && r.installedVersion === null));
await assert.rejects(stat(join(root, "current")));
const lockLeft = (await readdir(join(dataRoot, "workspace-dependencies"))).sort();
step("reset-done", { dataRootWorkspaceDependencies: lockLeft });
// ambient PATH still serves node after reset
const ambient = await exec("/bin/sh", ["-c", "command -v node"], { env: { ...process.env, PATH: prependPathEntries(process.env.PATH, dirs) } });
assert(!ambient.stdout.startsWith(root), "managed node still resolved after reset");
step("post-reset-ambient", { resolvesToManaged: false, ambient: ambient.stdout.trim() });

// 7. Install vs reset race, then converge.
const c = make(), d = make();
const race = await Promise.allSettled([c.install(), d.reset(), make().install()]);
step("install-reset-race", { results: race.map((r) => r.status) });
const final = await make().getStatus();
const consistent = final.runtimes.every((r) => r.healthy) || final.runtimes.every((r) => !r.healthy && r.installedVersion === null);
assert(consistent, JSON.stringify(final));
step("race-final", { healthy: final.runtimes.map((r) => r.healthy) });
await make().reset();
await rm(dataRoot, { recursive: true, force: true });
step("cleanup-done");
await writeFile(join(receiptDir, "real-service-run.json"), JSON.stringify(log, null, 2).replaceAll(tmpdir(), "<tmp>"));
console.log("OK");
