// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/security-workflow-reports.test.ts
// specs/security-workflows.md: security_report (row 1922), security_hardening (row 1927) and
// security_export (row 1915) through the real tool executor, a real Git repository and a fake gh.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SecurityExportOutput, SecurityHardeningOutput, SecurityReportOutput } from "@orvlet/contracts";
import { EVAL, SQL, TLS, reproducedFinding, withRepository, type Repo } from "./security-workflow-support.ts";

const exists = async (path: string) => readFile(path).then(() => true, () => false);

async function twoGroups(repo: Repo): Promise<{ reproduced: string; candidate: string; second: string }> {
  const reproduced = await reproducedFinding(repo);
  const candidate = await repo.call("security_finding", { action: "record", threat_id: "T1", file: "app/server.mjs", line: 1, title: "Entry reaches leak", message: "handleRequest calls leak" });
  assert.equal(candidate.success, true, JSON.stringify(candidate));
  const second = await repo.call("security_finding", { action: "record", threat_id: "T2", file: "src/a.ts", line: 1, title: "Eval of input", message: "run() evals its argument", rule: "code.js-eval", origin: "scanner" });
  assert.equal(second.success, true, JSON.stringify(second));
  return {
    reproduced,
    candidate: (candidate.output as { findings: { id: string }[] }).findings[0]!.id,
    second: (second.output as { findings: { id: string }[] }).findings[0]!.id,
  };
}

test("security_report groups findings by root cause and writes one report per vulnerability with a poc folder only when proof exists", async () => {
  await withRepository(async (repo) => {
    const ids = await twoGroups(repo);
    const preview = await repo.call("security_report", { action: "preview" }, { mode: "plan" });
    assert.equal(preview.success, true, JSON.stringify(preview));
    assert.equal(preview.requests.length, 0, "preview is read-only");
    const output = preview.output as SecurityReportOutput;
    assert.equal(output.reports.length, 2, "two root causes, not three reports");
    const [leak, eval_] = output.reports;
    assert.equal(leak!.title, "Leak");
    assert.deepEqual([...leak!.findingIds].sort(), [ids.reproduced, ids.candidate].sort(), "both findings of the sink share one report");
    assert.deepEqual(leak!.pocFiles, ["poc.sh"]);
    assert.match(leak!.report, /## Source excerpts[\s\S]*> {1,3}2 \| .*LEAKED/u, "the excerpt marks the finding line");
    assert.match(leak!.report, /## Verified claims\n\n- app\/server\.mjs:2: reproduced at [0-9a-f]{12} by `sh poc\.sh`/u);
    assert.match(leak!.report, /## Unverified claims[\s\S]*app\/server\.mjs:1: a candidate recorded by origin "model"/u);
    assert.match(leak!.report, /Files are in `poc\/` next to this report: `poc\.sh`/u);
    assert.equal(eval_!.title, "Eval of input");
    assert.deepEqual(eval_!.pocFiles, []);
    assert.match(eval_!.report, /No proof files exist for this group, so there is no `poc\/` folder\./u);
    assert.match(eval_!.report, /## Verified claims\n\n- None\./u);
    assert.equal(await exists(join(repo.root, ".orvlet", "security-reports")), false, "nothing written by preview");

    const denied = await repo.call("security_report", { action: "write" }, { mode: "build" });
    assert.equal(denied.success, false);
    assert.equal(denied.requests.length, 1, "write asks like Edit");
    assert.equal(await exists(join(repo.root, ".orvlet", "security-reports")), false, "denied: nothing written");

    const written = await repo.call("security_report", { action: "write", out_dir: "reports/vulns" }, { mode: "build", allow: true });
    assert.equal(written.success, true, JSON.stringify(written));
    const files = (written.output as SecurityReportOutput).filesWritten.sort();
    assert.deepEqual(files, ["reports/vulns/01-leak/poc/poc.sh", "reports/vulns/01-leak/report.md", "reports/vulns/02-eval-of-input/report.md"]);
    assert.equal(await readFile(join(repo.root, "reports/vulns/01-leak/poc/poc.sh"), "utf8"), "grep -q LEAKED app/server.mjs && echo LEAKED\n");
    assert.deepEqual(await readdir(join(repo.root, "reports/vulns/02-eval-of-input")), ["report.md"], "no poc folder without proof files");
    assert.match(await readFile(join(repo.root, "reports/vulns/01-leak/report.md"), "utf8"), /^# Leak\n/u);

    const some = await repo.call("security_report", { action: "preview", finding_ids: [ids.second] }, { mode: "plan" });
    assert.equal((some.output as SecurityReportOutput).reports.length, 1);
    assert.equal((await repo.call("security_report", { action: "preview", finding_ids: ["F-000000000000"] })).success, false);
  });
});

test("security_hardening compares options by risk, performance, compatibility and migration cost and changes code only after a pick", async () => {
  await withRepository(async (repo) => {
    await writeFile(join(repo.root, "src", "b.ts"), SQL);
    await writeFile(join(repo.root, "src", "t.ts"), TLS);
    const before = await readFile(join(repo.root, "src", "b.ts"), "utf8");
    const proposed = await repo.call("security_hardening", { action: "propose" }, { mode: "plan" });
    assert.equal(proposed.success, true, JSON.stringify(proposed));
    assert.equal(proposed.requests.length, 0, "a proposal that writes nothing is read-only");
    const output = proposed.output as SecurityHardeningOutput;
    assert.deepEqual(output.groups.map((group) => group.id), ["sql-injection", "dynamic-code", "transport-security"]);
    for (const group of output.groups) {
      assert.ok(group.options.length >= 2, `${group.id} offers a choice`);
      assert.equal(group.options.filter((option) => option.recommended).length, 1);
      for (const option of group.options) {
        for (const dimension of [option.residualRisk, option.performance, option.compatibility, option.migrationCost]) {
          assert.match(dimension.level, /^(low|medium|high)$/u);
          assert.ok(dimension.note.length > 5);
        }
      }
    }
    assert.equal(output.codeChanged, false);
    assert.match(output.portfolio!, /\| Option \| Residual risk \| Performance \| Compatibility \| Migration cost \|/u);
    assert.match(output.portfolio!, /No option chosen; no code was changed\./u);
    assert.equal(await readFile(join(repo.root, "src", "b.ts"), "utf8"), before, "source untouched");

    const denied = await repo.call("security_hardening", { action: "propose", write: true }, { mode: "build" });
    assert.equal(denied.success, false);
    assert.equal(denied.requests.length, 1);
    assert.equal(await exists(join(repo.root, ".orvlet", "security-hardening.md")), false);
    const saved = await repo.call("security_hardening", { action: "propose", write: true }, { mode: "build", allow: true });
    assert.equal(saved.success, true, JSON.stringify(saved));
    assert.match(await readFile(join(repo.root, ".orvlet", "security-hardening.md"), "utf8"), /^# Security hardening portfolio/u);

    // The pick always asks, even with full access, and is recorded only after the user allows it.
    const refused = await repo.call("security_hardening", { action: "choose", group: "sql-injection", option: "data-access-layer" }, { mode: "yolo" });
    assert.equal(refused.success, false);
    assert.equal(refused.requests.length, 1, "asked in yolo mode");
    assert.equal(await exists(join(repo.root, ".orvlet", "security-hardening.json")), false);
    const bad = await repo.call("security_hardening", { action: "choose", group: "sql-injection", option: "made-up" }, { mode: "yolo", allow: true });
    assert.equal(bad.success, false);
    const chosen = await repo.call("security_hardening", { action: "choose", group: "sql-injection", option: "data-access-layer" }, { mode: "yolo", allow: true });
    assert.equal(chosen.success, true, JSON.stringify(chosen));
    assert.equal((chosen.output as SecurityHardeningOutput).codeChanged, false);
    const file = JSON.parse(await readFile(join(repo.root, ".orvlet", "security-hardening.json"), "utf8")) as { choices: { group: string; option: string }[] };
    assert.deepEqual(file.choices.map(({ group, option }) => ({ group, option })), [{ group: "sql-injection", option: "data-access-layer" }]);
    const again = (await repo.call("security_hardening", { action: "propose" }, { mode: "plan" })).output as SecurityHardeningOutput;
    assert.match(again.portfolio!, /Chosen by the user: `data-access-layer`/u);
    assert.equal(await readFile(join(repo.root, "src", "b.ts"), "utf8"), before, "still no code change");
  });
});

async function fakeGh(): Promise<{ dir: string; log: () => Promise<{ args: string[]; stdin: string }[]>; restore: () => void }> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-fake-gh-"));
  // Records each call as JSON lines: its arguments and the standard input it received.
  await writeFile(
    join(dir, "gh"),
    [
      "#!/bin/sh",
      'D="$(dirname "$0")"',
      'IN="$(cat)"',
      'printf \'%s\\n\' "$IN" > "$D/stdin.$$"',
      'ARGS=""',
      'for a in "$@"; do ARGS="$ARGS$a\\n"; done',
      'printf \'%b\\0\' "$ARGS" >> "$D/args.log"',
      'cp "$D/stdin.$$" "$D/last-stdin.txt"; cat "$D/stdin.$$" >> "$D/stdin.log"; printf \'\\0\' >> "$D/stdin.log"; rm -f "$D/stdin.$$"',
      'if [ "$1" = "api" ]; then echo \'{"html_url":"https://github.com/acme/widgets/security/advisories/GHSA-test-test-test"}\'; else echo "https://github.com/acme/widgets/issues/7"; fi',
      "",
    ].join("\n"),
  );
  await chmod(join(dir, "gh"), 0o755);
  const previous = process.env.PATH;
  process.env.PATH = `${dir}:${previous ?? ""}`;
  return {
    dir,
    log: async () => {
      const args = (await readFile(join(dir, "args.log"), "utf8").catch(() => "")).split("\0").filter(Boolean);
      const stdin = (await readFile(join(dir, "stdin.log"), "utf8").catch(() => "")).split("\0").filter(Boolean);
      return args.map((entry, index) => ({ args: entry.split("\n").filter(Boolean), stdin: (stdin[index] ?? "").replace(/\n$/u, "") }));
    },
    restore: () => {
      process.env.PATH = previous;
    },
  };
}

test("security_export shows the exact payload, checks duplicates, and writes nothing until the user approves", async () => {
  const gh = await fakeGh();
  try {
    await withRepository(async (repo) => {
      const ids = await twoGroups(repo);
      const input = { destination: "github", target: "acme/widgets", finding_ids: [ids.reproduced, ids.second] };
      const preview = await repo.call("security_export", { action: "preview", ...input }, { mode: "plan" });
      assert.equal(preview.success, true, JSON.stringify(preview));
      assert.equal(preview.requests.length, 0, "preview is read-only");
      const shown = preview.output as SecurityExportOutput;
      assert.equal(shown.payloads.length, 2);
      assert.equal(shown.payloads[0]!.title, "Leak (app/server.mjs:2)");
      assert.equal(shown.payloads[0]!.target, "acme/widgets");
      assert.match(shown.payloads[0]!.body, /\*\*Verified\*\*\n- app\/server\.mjs:2: reproduced at/u);
      assert.match(shown.payloads[0]!.body, new RegExp(`Orvlet finding ${ids.reproduced}`, "u"));
      assert.deepEqual(await gh.log(), [], "preview called nothing");

      // Duplicates: an existing issue title, or (later) an earlier export.
      const dup = (await repo.call("security_export", { action: "preview", ...input, existing_titles: ["leak (app/server.mjs:2)"] }, { mode: "plan" })).output as SecurityExportOutput;
      assert.deepEqual(dup.duplicates.map((item) => item.findingId), [ids.reproduced]);
      assert.equal(dup.payloads.length, 1);
      const forced = (await repo.call("security_export", { action: "preview", ...input, existing_titles: ["leak (app/server.mjs:2)"], include_duplicates: true }, { mode: "plan" })).output as SecurityExportOutput;
      assert.equal(forced.payloads.length, 2);

      const approved = shown.payloads.map(({ title, body }) => ({ title, body }));
      // Not approved: nothing is created, in any mode, including full access.
      const denied = await repo.call("security_export", { action: "create", ...input, approved }, { mode: "yolo" });
      assert.equal(denied.success, false);
      assert.equal(denied.requests.length, 1, "asked even with full access");
      assert.equal(JSON.stringify(denied.requests[0]).includes("Leak (app/server.mjs:2)"), true, "the approval request carries the exact title");
      assert.deepEqual(await gh.log(), []);
      assert.equal(await exists(join(repo.root, ".orvlet", "security-exports.json")), false);
      // Approved, but with text that differs from what the findings produce: refused.
      const tampered = await repo.call("security_export", { action: "create", ...input, approved: [{ title: approved[0]!.title, body: `${approved[0]!.body} extra` }, approved[1]!] }, { mode: "yolo", allow: true });
      assert.equal(tampered.success, false);
      assert.match(tampered.error ?? JSON.stringify(tampered.output), /differ/u);
      assert.deepEqual(await gh.log(), []);
      assert.equal((await repo.call("security_export", { action: "create", ...input }, { mode: "yolo", allow: true })).success, false, "create without approved text");

      const created = await repo.call("security_export", { action: "create", ...input, approved }, { mode: "yolo", allow: true });
      assert.equal(created.success, true, JSON.stringify(created));
      const calls = await gh.log();
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[0]!.args, ["issue", "create", "--repo", "acme/widgets", "--title", approved[0]!.title, "--body-file", "-"]);
      assert.equal(calls[0]!.stdin, approved[0]!.body, "the approved body goes through stdin, unchanged");
      assert.equal((created.output as SecurityExportOutput).created[0]!.link, "https://github.com/acme/widgets/issues/7");
      const record = JSON.parse(await readFile(join(repo.root, ".orvlet", "security-exports.json"), "utf8")) as { exports: { findingId: string; link?: string }[] };
      assert.deepEqual(record.exports.map((entry) => entry.findingId).sort(), [ids.reproduced, ids.second].sort());

      // The next preview sees them as already exported.
      const again = (await repo.call("security_export", { action: "preview", ...input }, { mode: "plan" })).output as SecurityExportOutput;
      assert.equal(again.payloads.length, 0);
      assert.equal(again.duplicates.length, 2);
      assert.match(again.duplicates[0]!.reason, /already exported to github acme\/widgets/u);
      assert.equal((await repo.call("security_export", { action: "create", ...input, approved: [] }, { mode: "yolo", allow: true })).success, false, "nothing left to create");
      assert.equal((await repo.call("security_export", { action: "preview", ...input, target: "not a repo" }, { mode: "plan" })).success, false);
    });
  } finally {
    gh.restore();
    await rm(gh.dir, { recursive: true, force: true });
  }
});

test("security_export creates one private draft advisory, hands Linear and Jira payloads to the user's own tool, and takes at most 25 findings", async () => {
  const gh = await fakeGh();
  try {
    await withRepository(async (repo) => {
      const ids = await twoGroups(repo);
      const advisory = { destination: "github_advisory", target: "acme/widgets", finding_ids: [ids.reproduced, ids.candidate], advisory: { ecosystem: "npm", package: "widgets", vulnerable_version_range: "< 2.0.0", patched_versions: "2.0.0" } };
      const missing = await repo.call("security_export", { action: "preview", ...advisory, advisory: undefined }, { mode: "plan" });
      assert.equal(missing.success, false);
      const preview = (await repo.call("security_export", { action: "preview", ...advisory }, { mode: "plan" })).output as SecurityExportOutput;
      assert.equal(preview.payloads.length, 1, "one advisory for the selected findings");
      const body = JSON.parse(preview.payloads[0]!.body) as { summary: string; severity: string; vulnerabilities: { package: { ecosystem: string; name: string } }[] };
      assert.equal(body.severity, "high");
      assert.deepEqual(body.vulnerabilities[0]!.package, { ecosystem: "npm", name: "widgets" });
      const created = await repo.call("security_export", { action: "create", ...advisory, approved: [{ title: preview.payloads[0]!.title, body: preview.payloads[0]!.body }] }, { mode: "yolo", allow: true });
      assert.equal(created.success, true, JSON.stringify(created));
      const [call] = await gh.log();
      assert.deepEqual(call!.args, ["api", "--method", "POST", "repos/acme/widgets/security-advisories", "--input", "-"]);
      assert.equal(call!.stdin, preview.payloads[0]!.body);
      assert.match((created.output as SecurityExportOutput).created[0]!.link ?? "", /^https:\/\/github\.com\/acme\/widgets\/security\/advisories\//u);

      // Linear: no client in Orvlet; the approved payload is saved for the user's own connected tool.
      const linear = { destination: "linear", target: "ENG", finding_ids: [ids.second] };
      const lp = (await repo.call("security_export", { action: "preview", ...linear }, { mode: "plan" })).output as SecurityExportOutput;
      const made = await repo.call("security_export", { action: "create", ...linear, approved: lp.payloads.map(({ title, body: text }) => ({ title, body: text })) }, { mode: "yolo", allow: true });
      assert.equal(made.success, true, JSON.stringify(made));
      const handoff = (made.output as SecurityExportOutput).created[0]!.handoffFile!;
      assert.match(handoff, /^\.orvlet\/security-exports\/[0-9a-f]{12}-linear-1\.json$/u);
      assert.equal(JSON.parse(await readFile(join(repo.root, handoff), "utf8")).title, lp.payloads[0]!.title);
      assert.equal((await gh.log()).length, 1, "no gh call for Linear");
      assert.match(preview.notes.join(" "), /Preview only/u);

      const many = Array.from({ length: 26 }, (_v, index) => `F-${index.toString(16).padStart(12, "0")}`);
      const over = await repo.call("security_export", { action: "preview", destination: "jira", target: "SEC", finding_ids: many }, { mode: "plan" });
      assert.equal(over.success, false, "more than 25 findings are refused");
      await mkdir(join(repo.root, "x"), { recursive: true });
    });
  } finally {
    gh.restore();
    await rm(gh.dir, { recursive: true, force: true });
  }
});

test("the fixtures used above are real findings of the shared rules", () => {
  assert.match(EVAL, /eval\(/u);
});
