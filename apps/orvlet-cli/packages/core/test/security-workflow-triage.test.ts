// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/security-workflow-triage.test.ts
// specs/security-workflows.md, security_triage (row 1920): one verdict per input with evidence for and
// against, SARIF results, advisories against lock files, tickets and claims; read-only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { SecurityTriageOutput } from "@orvlet/contracts";
import { compareVersions } from "../src/tool/security-workflow/dependency-versions.ts";
import { extractReferences } from "../src/tool/security-workflow/triage.ts";
import { EVAL, SQL, git, withRepository, type Repo } from "./security-workflow-support.ts";

async function snapshot(root: string): Promise<string> {
  const lines: string[] = [];
  const walk = async (dir: string) => {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else lines.push(`${path.slice(root.length)} ${createHash("sha256").update(await readFile(path)).digest("hex")}`);
    }
  };
  await walk(root);
  return `${lines.join("\n")}\n${await git(root, "status", "--porcelain")}\n${await git(root, "rev-parse", "HEAD")}`;
}

async function seed(repo: Repo): Promise<void> {
  await writeFile(join(repo.root, "src", "b.ts"), SQL);
  await writeFile(join(repo.root, "package.json"), JSON.stringify({ name: "x", dependencies: { lodash: "^4.17.0" } }));
  await writeFile(
    join(repo.root, "package-lock.json"),
    JSON.stringify({ lockfileVersion: 3, packages: { "": { name: "x" }, "node_modules/lodash": { version: "4.17.20" } } }),
  );
  await mkdir(join(repo.root, "reports"));
  const location = (file: string, line: number) => ({ physicalLocation: { artifactLocation: { uri: file }, region: { startLine: line } } });
  await writeFile(
    join(repo.root, "reports", "scan.sarif"),
    JSON.stringify({
      version: "2.1.0",
      runs: [
        {
          tool: { driver: { name: "other-scanner" } },
          results: [
            { ruleId: "js/code-injection", message: { text: "eval of user input" }, locations: [location("src/a.ts", 1)] },
            { ruleId: "js/sql-injection", message: { text: "SQL built from input" }, locations: [location("src/a.ts", 1)] },
            { ruleId: "js/xss", message: { text: "xss" }, locations: [location("src/gone.ts", 3)] },
            { ruleId: "js/xss", message: { text: "xss" }, locations: [location("src/c.ts", 99)] },
            { ruleId: "js/xss", message: { text: "xss" }, locations: [location("src/c.ts", 1)] },
          ],
        },
      ],
    }),
  );
}

test("security_triage returns one verdict per input with evidence, and changes nothing in the repository", async () => {
  await withRepository(async (repo) => {
    await seed(repo);
    const before = await snapshot(repo.root);
    const result = await repo.call(
      "security_triage",
      {
        items: [
          { kind: "sarif", ref: "reports/scan.sarif" },
          { kind: "advisory", ref: "CVE-2021-23337", package: "lodash", fixed_in: "4.17.21" },
          { kind: "advisory", ref: "CVE-2020-8203", package: "lodash", fixed_in: "4.17.19" },
          { kind: "advisory", ref: "GHSA-cfh5-3ghh-wfjx", package: "left-pad", fixed_in: "1.3.0" },
          { kind: "advisory", ref: "CVE-2022-0001" },
          { kind: "ticket", ref: "SEC-12", text: "SQL injection in src/b.ts:1 reported by the scanner" },
          { kind: "claim", ref: "There is an XSS in src/missing.ts:3" },
          { kind: "claim", ref: "The login is vulnerable somewhere" },
        ],
      },
      { mode: "plan" },
    );
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(result.requests.length, 0, "read-only: no approval, even in plan mode");
    const output = result.output as SecurityTriageOutput;
    const verdicts = output.verdicts.map((verdict) => verdict.verdict);
    assert.deepEqual(verdicts, [
      "confirmed", // sarif 1: eval rule matches a.ts:1 and the class matches
      "undetermined", // sarif 2: a.ts:1 matches a different class than SQL
      "ruled_out", // sarif 3: file missing
      "ruled_out", // sarif 4: line beyond the end
      "undetermined", // sarif 5: line exists, no rule matches
      "confirmed", // lodash 4.17.20 < 4.17.21
      "ruled_out", // 4.17.20 >= 4.17.19
      "ruled_out", // package not a dependency
      "undetermined", // no package named
      "confirmed", // ticket: sql rule at b.ts:1
      "ruled_out", // claim names a missing file
      "undetermined", // nothing checkable
    ]);
    assert.equal(output.verdicts.length, 12);
    assert.deepEqual([output.confirmed, output.ruledOut, output.undetermined], [3, 5, 4]);
    const [first, second, , , fifth, lodash] = output.verdicts;
    assert.match(first!.evidenceFor.join(" "), /src\/a\.ts:1 matches rule code\.js-eval/u);
    assert.match(second!.evidenceFor.join(" "), /matches code\.js-eval/u);
    assert.match(second!.evidenceAgainst.join(" "), /different class/u);
    assert.match(fifth!.evidenceAgainst.join(" "), /No local scan rule matches/u);
    assert.match(lodash!.evidenceFor.join(" "), /package-lock\.json has lodash 4\.17\.20 \(locked\)/u);
    assert.equal(await snapshot(repo.root), before, "files, Git status and HEAD are unchanged");
  });
});

test("version comparison and reference extraction", () => {
  assert.equal(compareVersions("4.17.20", "4.17.21"), -1);
  assert.equal(compareVersions("4.17.21", "4.17.21"), 0);
  assert.equal(compareVersions("^4.18.0", "4.17.21"), 1);
  assert.equal(compareVersions("1.2", "1.2.0"), 0);
  assert.deepEqual(extractReferences("see src/a.ts:10 and lib/x.py, not 1.2.3 or http://x.example/y.js"), [
    { file: "src/a.ts", line: 10 },
    { file: "lib/x.py" },
  ]);
});

test("a SARIF file that is missing, not JSON or inside a secret file is one undetermined input", async () => {
  await withRepository(async (repo) => {
    await writeFile(join(repo.root, "bad.sarif"), "not json");
    const result = await repo.call("security_triage", {
      items: [{ kind: "sarif", ref: "nope.sarif" }, { kind: "sarif", ref: "bad.sarif" }, { kind: "sarif", ref: ".env" }],
    });
    const output = result.output as SecurityTriageOutput;
    assert.deepEqual(output.verdicts.map((verdict) => verdict.verdict), ["undetermined", "undetermined", "undetermined"]);
    assert.match(output.verdicts[0]!.evidenceAgainst.join(" "), /does not exist/u);
    assert.match(output.verdicts[1]!.evidenceAgainst.join(" "), /not valid JSON/u);
    assert.match(output.verdicts[2]!.evidenceAgainst.join(" "), /may contain secrets/u);
  });
});

test("a line marked security-scan: ignore is ruled out with that evidence; the EVAL fixture is real", async () => {
  await withRepository(async (repo) => {
    await writeFile(join(repo.root, "src", "ok.ts"), `${EVAL.trimEnd()} // security-scan: ignore\n`);
    const result = await repo.call("security_triage", { items: [{ kind: "claim", ref: "eval problem at src/ok.ts:1" }] });
    const verdict = (result.output as SecurityTriageOutput).verdicts[0]!;
    assert.equal(verdict.verdict, "ruled_out");
    assert.match(verdict.evidenceAgainst.join(" "), /security-scan: ignore/u);
  });
});
