// Row 1607 (specs/release-provenance-sbom.md, "Provenance report"): contributor, upstream-boundary
// and license-header inventory from one commit of a temporary git repository. No network.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildReport, collectRoots, headerHits, normalizeHolder } from "../scripts/provenance-report.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "provenance-report.mjs");
let repo = "";
let upstreamSha = "";

function commit(message, author, files, trailer = "") {
  return (async () => {
    for (const [path, body] of Object.entries(files)) {
      await mkdir(dirname(join(repo, path)), { recursive: true });
      await writeFile(join(repo, path), body);
    }
    execFileSync("git", ["-C", repo, "add", "-A"]);
    const env = { ...process.env, GIT_AUTHOR_NAME: author, GIT_AUTHOR_EMAIL: `${author.replace(/\W/g, "")}@example.invalid`,
      GIT_COMMITTER_NAME: author, GIT_COMMITTER_EMAIL: "c@example.invalid", GIT_AUTHOR_DATE: "2026-09-20T00:00:00Z", GIT_COMMITTER_DATE: "2026-09-20T00:00:00Z" };
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", trailer ? `${message}\n\n${trailer}` : message], { env });
    return execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  })();
}

const config = () => ({
  product: "Orvlet", license: "Apache-2.0",
  upstream: { name: "ZCode", license: "Apache-2.0", lastImportCommit: upstreamSha },
  rightsRecords: { Owner: "project owner" },
  assistantTrailerPattern: "^Claude",
  scanRoots: ["packages"],
});

before(async () => {
  repo = await mkdtemp(join(tmpdir(), "orvlet-provenance-"));
  execFileSync("git", ["init", "-q", repo]);
  await commit("upstream", "Upstream Dev", { "packages/a.ts": "// Copyright 2026 Z.AI Co., Ltd\nexport {};\n" });
  upstreamSha = await commit("open source", "Upstream Two", { "packages/b.ts": "export {};\n" });
  await commit("fork", "Owner", {
    "packages/own.ts": "// SPDX-License-Identifier: Apache-2.0\n// Copyright 2026 Orvlet contributors.\n",
    "packages/vendor/x.js": "/* SPDX-License-Identifier: MIT */\n// Copyright (c) 2021 Some Vendor Inc.\n",
    "packages/copied/y.ts": "// Copyright 2019 Other Author\n",
    "third-party/copied-components.json": JSON.stringify([{ id: "x", roots: ["packages/vendor"] }]),
  }, "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\nCo-Authored-By: Pat Helper <pat@example.invalid>");
  await commit("drive-by", "Outside Contributor", { "packages/c.ts": "// SPDX-License-Identifier: Apache-2.0\n" });
  await writeFile(join(repo, "third-party", "provenance-config.json"), JSON.stringify(config()));
  execFileSync("git", ["-C", repo, "add", "-A"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Owner", "-c", "user.email=o@example.invalid", "commit", "-q", "-m", "config"]);
});
after(() => rm(repo, { recursive: true, force: true }));

test("contributors, upstream boundary and rights records", () => {
  const report = buildReport({ repo, commit: "HEAD", config: config(), inventories: [{ doc: [{ roots: ["packages/vendor"] }] }] });
  assert.equal(report.commits, 5);
  assert.equal(report.upstream.commitsInHistory, 2);
  const byName = Object.fromEntries(report.contributors.map((c) => [c.name, c]));
  assert.equal(byName.Owner.commits, 2);
  assert.equal(byName.Owner.rightsBasis, "project owner");
  assert.match(byName["Upstream Dev"].rightsBasis, /upstream ZCode import under Apache-2.0/);
  assert.equal(byName["Outside Contributor"].rightsBasis, null);
  assert.deepEqual(report.summary.contributorsWithoutRightsRecord, ["Outside Contributor"]);
  assert.deepEqual(report.coAuthors.map((c) => [c.name, c.kind]).sort(), [["Claude Opus 5.5", "assistant"], ["Pat Helper", "person"]]);
  assert.doesNotMatch(JSON.stringify(report), /@example\.invalid|noreply@/);
});

test("license headers and third-party copyrights are inventoried against recorded roots", () => {
  const report = buildReport({ repo, commit: "HEAD", config: config(), inventories: [{ doc: [{ roots: ["packages/vendor"] }] }] });
  assert.deepEqual(report.headers.spdxLicenses, { "Apache-2.0": 2, MIT: 1 });
  assert.deepEqual(report.headers.nonProjectLicenseFiles, [{ path: "packages/vendor/x.js", license: "MIT", inventoried: true }]);
  const third = Object.fromEntries(report.headers.thirdPartyCopyrightFiles.map((t) => [t.path, t.inventoried]));
  assert.deepEqual(third, { "packages/copied/y.ts": false, "packages/vendor/x.js": true });
  assert.equal(report.summary.thirdPartyFilesNotInInventory, 1);
  assert.ok(report.headers.copyrightHolders["2026 Z.AI Co., Ltd"] >= 1);
});

test("the report is deterministic for one commit", () => {
  const a = buildReport({ repo, commit: "HEAD", config: config(), inventories: [] });
  const b = buildReport({ repo, commit: "HEAD", config: config(), inventories: [] });
  assert.equal(JSON.stringify(a), JSON.stringify(b));
});

test("helpers parse git grep output and holders", () => {
  assert.deepEqual(headerHits("abc:p/x.ts:3:// SPDX\nabc:p/y.ts:40:// late\n", "abc", 10), [{ path: "p/x.ts", text: "// SPDX" }]);
  assert.equal(normalizeHolder(" * Copyright (c) 2021 Some Vendor Inc. */"), "2021 Some Vendor Inc");
  assert.deepEqual([...collectRoots({ copied: [{ roots: ["a/", "b"] }], nested: { x: { paths: ["c"] } } })].sort(), ["a", "b", "c"]);
  const engine = { components: [{ adaptedSource: "pkg/engine/Src/X.swift", localPatches: [{ file: "patches/p.patch", manifest: "m.json" }] }] };
  assert.deepEqual([...collectRoots(engine, new Set(), "pkg/engine")].sort(), ["pkg/engine/Src/X.swift", "pkg/engine/patches/p.patch"]);
});

test("the CLI reads config and inventories from the commit", () => {
  const result = spawnSync(process.execPath, [SCRIPT, "--repo", repo], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.headers.thirdPartyCopyrightFiles.find((t) => t.path === "packages/vendor/x.js").inventoried, true);
  assert.match(result.stderr, /5 commits, 4 authors, 1 without rights record, 1 third-party header file\(s\) not in inventory/);
});
