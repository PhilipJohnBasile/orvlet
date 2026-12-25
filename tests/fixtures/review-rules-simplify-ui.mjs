// Real Electron acceptance for ledger rows 1672 and 1655 on the source desktop app (disposable
// profile, scripted loopback model): the Review pane's Review changes applies the trusted
// repository's AGENTS.md review rules and the finding card names the rule; Simplify changes shows
// proposed cleanup edits as diffs, Accept writes only that edit through the file service and Reject
// writes nothing.
// Run: node scripts/ensure-electron-binary.mjs && pnpm exec tsx tests/fixtures/review-rules-simplify-ui.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { startScriptedModel } from "../../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";
import { launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const BASE = "export function total(values) {\n  return values.reduce((sum, value) => sum + value, 0);\n}\n";
const CHANGED = [
  "export function total(values) {",
  "  const sum = values.reduce((acc, value) => acc + value, 0);",
  "  console.log(`total ${sum}`);",
  "  return sum;",
  "}",
  "",
  "export function sumAll(values) {",
  "  return values.reduce((acc, value) => acc + value, 0);",
  "}",
  "",
].join("\n");
const DUPLICATE = "export function sumAll(values) {\n  return values.reduce((acc, value) => acc + value, 0);\n}\n";
const systemOf = (body) => String((body.messages ?? [])[0]?.content ?? "");
const reviewerSystems = [];

const model = await startScriptedModel((body) => {
  const system = systemOf(body);
  if (system.includes("careful code reviewer")) {
    reviewerSystems.push(system);
    return {
      text: JSON.stringify({
        findings: [{ path: "src/total.ts", startLine: 3, endLine: 3, severity: "medium", priority: "P1", title: "console.log in src/", body: "Use log() from src/log.ts (review rule R1).", ruleIds: ["R1"] }],
        summary: "One rule violation.",
      }),
    };
  }
  if (system.includes("simplifies a set of changes")) {
    return {
      text: JSON.stringify({
        edits: [
          { path: "src/total.ts", kind: "duplication", title: "Remove sumAll, a copy of total's reduce", body: "sumAll repeats total; callers can use total.", search: `\n${DUPLICATE}`, replace: "" },
          { path: "src/total.ts", kind: "complexity", title: "Inline the sum variable", body: "Return the reduce directly.", search: "  return sum;\n", replace: "  return sum; // kept\n" },
        ],
      }),
    };
  }
  return { text: "Ready." };
});
const fixture = await createAcpHome(model.port, undefined, { modelProperties: { promptProfile: "full", contextWindow: 16384 } });
const repo = join(fixture.home, "rules project");
await mkdir(join(repo, "src"), { recursive: true });
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const git = (...args) => execFileSync("git", args, { cwd: repo, env: gitEnv, encoding: "utf8" });
git("init", "-q", "-b", "main");
await writeFile(join(repo, "AGENTS.md"), "# Project\n\n## Review rules\n\n- Never call `console.log` in `src/`; use `log()` from `src/log.ts`. Rank it P1.\n");
await writeFile(join(repo, "src/total.ts"), BASE);
await writeFile(join(repo, "src/other.ts"), "export const other = 1;\n");
git("add", ".");
git("commit", "-q", "-m", "first");
await writeFile(join(repo, "src/total.ts"), CHANGED);
// The user trusted this folder (the same file the trust prompt writes).
await writeFile(join(fixture.home, ".orvlet", "cli", "folder-trust.json"), JSON.stringify({ version: 1, migrated: true, folders: { [repo]: { decision: "trusted", decidedAt: Date.now(), source: "prompt" } } }));
await writeFile(
  join(fixture.home, ".orvlet/v2/setting.json"),
  JSON.stringify({ desktopChromiumHardwareAccelerationEnabled: false, settingsSyncFirstRunPromptHandled: true, lastWorkspaceSession: [{ kind: "local", workspacePath: repo, workspacePurpose: "project" }], recentProjects: [repo] }),
);
const report = { rows: [1672, 1655], directory: fixture.home, steps: [], errors: [], passed: false };
let desktop;
let page;
const shot = (name) => page.screenshot({ path: join(fixture.home, `${name}.png`), fullPage: true }).catch(() => {});

try {
  console.log(`Review rules and simplify acceptance directory: ${fixture.home}`);
  desktop = await launchDesktop(fixture, "Orvlet review rules acceptance");
  page = desktop.page;
  page.on("pageerror", (error) => report.errors.push(error.message));
  await page.getByTestId("v4-composer-input").click();
  await page.keyboard.type("hello");
  await page.keyboard.press("Enter");
  await page.getByText("Ready.", { exact: true }).first().waitFor({ timeout: 60_000 });
  await page.getByTestId("side-pane-toggle").click();
  await page.getByTestId("workbench-tools-landing").getByRole("button", { name: "Changes", exact: true }).click();
  const gitPane = page.getByTestId("git-pane").first();
  await waitFor(async () => (await gitPane.innerText().catch(() => "")).includes("total.ts"), "changed file in the Review pane", 30_000);

  // Row 1672: Review changes with the repository's rules.
  await page.getByTestId("change-review-start").click();
  const rules = page.getByTestId("change-review-rules");
  await rules.waitFor({ timeout: 60_000 });
  const rulesText = await rules.innerText();
  assert.match(rulesText, /Review rules: 1 rule applied from AGENTS\.md/u);
  assert.equal(await rules.getAttribute("data-rules-status"), "applied");
  await waitFor(async () => (await page.getByTestId("change-review-finding-rules").count()) > 0, "a finding card naming the rule", 30_000);
  const findingRules = await page.getByTestId("change-review-finding-rules").first().innerText();
  assert.match(findingRules, /Applies review rule R1/u);
  assert.match(reviewerSystems.at(-1) ?? "", /R1 \(AGENTS\.md\): Never call `console\.log`/u);
  report.steps.push({ name: "Review changes applies the trusted folder's AGENTS.md review rule; the card cites R1", rules: rulesText, findingRules });
  await shot("01-review-rules");

  // Row 1655: Simplify changes, accept one edit, reject the other.
  await page.getByTestId("change-simplify-start").click();
  await waitFor(async () => (await page.getByTestId("change-simplify-edit").count()) === 2, "two proposed edits", 60_000);
  const patch = await page.getByTestId("change-simplify-patch").first().innerText();
  assert.match(patch, /-export function sumAll/u);
  await shot("02-simplify-proposed");
  await page.getByTestId("change-simplify-accept").first().click();
  await waitFor(async () => (await readFile(join(repo, "src/total.ts"), "utf8")) === CHANGED.replace(`\n${DUPLICATE}`, ""), "the accepted edit on disk", 20_000);
  await page.getByTestId("change-simplify-reject").first().click();
  await waitFor(async () => (await page.locator("[data-edit-state='rejected']").count()) === 1, "the second edit rejected", 10_000);
  await delay(500);
  assert.equal(await readFile(join(repo, "src/total.ts"), "utf8"), CHANGED.replace(`\n${DUPLICATE}`, ""), "Reject wrote nothing");
  assert.equal(await readFile(join(repo, "src/other.ts"), "utf8"), "export const other = 1;\n", "a file outside the changes is untouched");
  assert.deepEqual(git("status", "--porcelain").split("\n").filter(Boolean), [" M src/total.ts"]);
  report.steps.push({ name: "Simplify changes shows two edits as diffs; Accept writes only that edit; Reject writes nothing; no other file changes" });
  await shot("03-simplify-applied");

  assert.deepEqual(report.errors, [], "no renderer page errors");
  report.passed = true;
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  await shot("failure");
  process.exitCode = 1;
} finally {
  if (desktop) await quitDesktop(desktop.app).catch(() => {});
  try {
    process.kill(-desktop?.app.process().pid, "SIGKILL");
  } catch {}
  await model.close();
  await delay(100);
  report.limitations = "Source Electron app, scripted loopback model, disposable profile. The real-model review and simplify runs are separate receipts.";
  await writeFile(join(fixture.home, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
}
