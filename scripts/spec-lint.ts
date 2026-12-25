// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// `pnpm spec:lint`: the spec lint gate (specs/spec-lint.md). Exits 1 when the checkout's specs have a dangling
// link, a duplicate id, a parent cycle or a lint finding. Read-only.
import { readFile, readdir, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { SpecIndex, isValid, lintSpecIndex, validateGraph, type SpecFileSystem } from "../packages/shared/src/spec-graph/index.js";

const root = resolve(process.argv[2] ?? process.cwd());
const fs: SpecFileSystem = {
  async listDirectory(path) {
    try {
      return (await readdir(path, { withFileTypes: true })).map((entry) => ({
        name: entry.name,
        kind: entry.isSymbolicLink() ? "symlink" : entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other",
      }));
    } catch {
      return null;
    }
  },
  async stat(path) {
    try {
      const info = await stat(path);
      return info.isFile() ? { mtimeMs: info.mtimeMs, sizeBytes: info.size } : null;
    } catch {
      return null;
    }
  },
  readText: (path) => readFile(path, "utf8"),
};

const index = new SpecIndex(root, fs);
const graph = await index.graph();
const report = validateGraph(graph);
const lint = await lintSpecIndex(index);
for (const link of report.danglingLinks) console.error(`dangling: ${link.fromPath} ${link.kind} -> ${link.target}`);
for (const duplicate of report.duplicateIds) console.error(`duplicate id ${duplicate.id}: ${duplicate.paths.join(", ")}`);
for (const cycle of report.parentCycles) console.error(`parent cycle: ${cycle.ids.join(" -> ")}`);
for (const finding of lint) console.error(`lint ${finding.rule}: ${finding.message}${finding.line ? ` (line ${finding.line})` : ""}`);
const failed = !isValid(report) || lint.length > 0;
console.log(`${failed ? "FAIL" : "ok"}: ${graph.nodes.size} specs, ${report.danglingLinks.length} dangling, ${report.duplicateIds.length} duplicate ids, ${report.parentCycles.length} cycles, ${lint.length} lint findings`);
process.exit(failed ? 1 : 0);
