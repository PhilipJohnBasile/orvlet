// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Snapshot the approved executable and the same adjacent resource-bundle layout used by
// build-orvlet-engine.mjs. Never writes the source build or replaces an existing snapshot.
import assert from "node:assert/strict";
import { cp, mkdir, readdir, readFile, writeFile, chmod } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import { parseArgs, promisify } from "node:util";
import { execFile } from "node:child_process";
const run = promisify(execFile);
const { values } = parseArgs({ options: { binary: { type: "string" }, sha: { type: "string" }, resources: { type: "string" }, out: { type: "string" } } });
assert.ok(values.binary && values.sha && values.resources && values.out);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const binary = await readFile(values.binary); assert.equal(sha(binary), values.sha);
const target = resolve(values.out); await mkdir(target, { recursive: false, mode: 0o700 });
const names = (await readdir(values.resources)).filter((name) => name.endsWith(".bundle")).sort();
assert.ok(names.includes("mlx-swift_Cmlx.bundle"), "The native MLX Metal bundle is required");
async function tree(directory, base = directory) {
  const rows = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) rows.push(...await tree(path, base));
    else { assert.ok(entry.isFile(), "Runtime resources must not resolve outside the snapshot through symlinks");
      const bytes = await readFile(path); rows.push({ path: relative(base, path), bytes: bytes.length, sha256: sha(bytes) }); }
  }
  return rows.sort((a, b) => a.path.localeCompare(b.path));
}
const bundles = [];
for (const name of names) {
  const before = await tree(join(values.resources, name));
  await cp(join(values.resources, name), join(target, name), { recursive: true, dereference: false, errorOnExist: true });
  const copied = await tree(join(target, name)); const after = await tree(join(values.resources, name));
  assert.deepEqual(copied, before, "Copied bundle does not match its source");
  assert.deepEqual(after, before, "Source bundle changed while staging; discard this snapshot");
  bundles.push({ name, files: copied });
}
const executable = join(target, "orvlet-engine"); await writeFile(executable, binary, { mode: 0o700 }); await chmod(executable, 0o700);
const { stdout: libraries } = await run("otool", ["-L", executable]);
const linked = libraries.trim().split("\n").slice(1).map((line) => line.trim().split(" (", 1)[0]);
assert.ok(linked.every((path) => path.startsWith("/System/") || path.startsWith("/usr/lib/")), "Non-system dynamic dependencies need an explicit snapshot adapter");
const { stdout: osBuild } = await run("sw_vers", ["-buildVersion"]);
await writeFile(join(target, "runtime-manifest.json"), JSON.stringify({ executable, sha256: values.sha, bytes: binary.length,
  sourceExecutable: values.binary, sourceResources: values.resources, osBuild: osBuild.trim(), linkedSystemLibraries: linked, bundles }, null, 2));
console.log(JSON.stringify({ executable, sha256: values.sha, bundles: names, manifest: join(target, "runtime-manifest.json") }));
