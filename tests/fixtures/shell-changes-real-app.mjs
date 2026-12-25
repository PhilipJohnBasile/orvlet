// Real desktop acceptance for automatic changed-file discovery around a Bash command (row 1392,
// specs/shell-command-diffs.md). A scripted loopback model asks for one shell command in a disposable
// Git project; the user allows it; the tool result lists the changed files with their automatic
// content diffs and Open diff shows a file's diff in the side pane's diff view.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel } from "./desktop-session.mjs";

const base = realpathSync(await mkdtemp(join(tmpdir(), "orvlet-shell-changes-")));
const report = { base, checks: [], passed: false };
const repo = join(base, "proj");
await mkdir(join(repo, "src"), { recursive: true });
const g = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
g("init", "-q", "-b", "main");
g("config", "user.email", "t@example.test");
g("config", "user.name", "T");
await writeFile(join(repo, "src/app.ts"), "export const version = 1;\n");
await writeFile(join(repo, "README.md"), "# Proj\n");
g("add", ".");
g("commit", "-qm", "base");
await writeFile(join(repo, "notes.tmp"), "scratch\n");
const COMMAND = "sed -i '' 's/version = 1/version = 2/' src/app.ts && printf 'export const added = true;\\n' > src/added.ts && rm notes.tmp";
const model = await startScriptedModel((text, _body, offersTools) => {
  if (!offersTools) return undefined;
  if (text.includes("Changed files during this command")) return { text: "Updated the version and added a module." };
  return { toolCall: { id: "bash-1", name: "Bash", arguments: { command: COMMAND, description: "Bump the version" } } };
});
const s = await launchDesktop({ modelPort: model.port, workspaces: [repo], name: "shell-changes" });
const { page } = s;
try {
  await page.getByTestId("v4-composer-input").click();
  await page.keyboard.type("Bump the version");
  await page.keyboard.press("Enter");
  report.step = "approval";
  // "Ask before changes": a writing command asks; allow it once.
  // Depending on the permission profile the command may ask; allow it when asked.
  // The approval card preselects "Allow (only this time)"; Confirm submits it.
  const allow = page.getByRole("button", { name: "Confirm", exact: true }).first();
  report.step = "result";
  const turn = await (async () => {
    for (let i = 0; i < 160; i++) {
      const found = model.requests.find((r) => r.offersTools && r.text.includes("Changed files during this command"));
      if (found) return found;
      if (await allow.isVisible().catch(() => false)) {
        report.asked = true;
        await allow.click();
      }
      await delay(250);
    }
    return undefined;
  })();
  assert.ok(turn, "the model received the changed-file list");
  for (const line of ["modified: src/app.ts", "added: src/added.ts", "deleted: notes.tmp"]) assert.ok(turn.text.includes(line), `model text has ${line}`);
  report.checks.push("1392: after the user allowed a writing Bash command, the next model turn listed modified src/app.ts, added src/added.ts and deleted notes.tmp by name");
  // Expand the tool card if collapsed, then find the changed-files list.
  const list = page.getByTestId("shell-changed-files").first();
  // The tool card sits inside the collapsed "Worked for …" history; expand it, then the card.
  await page.getByText(/^Worked for/u).first().click({ timeout: 5_000 }).catch(() => {});
  await delay(800);
  await page.screenshot({ path: join(base, "history-open.png") });
  // One click on the command row opens its details (a second click would close them again).
  await page.getByText(/sed -i/u).first().click({ timeout: 5_000 }).catch(() => {});
  await delay(1_500);
  report.afterToolClick = (await page.locator("body").innerText()).slice(0, 2500);
  await page.screenshot({ path: join(base, "expanded.png") });
  await list.waitFor({ timeout: 20_000 });
  report.listText = await list.innerText();
  assert.match(report.listText, /modified\s*src\/app\.ts/u);
  assert.match(report.listText, /added\s*src\/added\.ts/u);
  assert.match(report.listText, /deleted\s*notes\.tmp/u);
  // Automatic content diffs (specs/shell-command-diffs.md, "Automatic content diffs"): each small
  // text file carries its diff inline; the model text stays names only.
  const inlineDiffs = list.getByTestId("shell-changed-file-diff");
  assert.equal(await inlineDiffs.count(), 3, "modified, added and deleted files each carry a diff");
  report.inlineDiffs = await inlineDiffs.evaluateAll((nodes) => nodes.map((node) => node.querySelector("pre")?.textContent ?? ""));
  assert.ok(report.inlineDiffs.some((patch) => patch.includes("-export const version = 1;") && patch.includes("+export const version = 2;")), "src/app.ts diff");
  assert.ok(report.inlineDiffs.some((patch) => patch.includes("+export const added = true;")), "src/added.ts diff");
  assert.ok(report.inlineDiffs.some((patch) => patch.includes("-scratch")), "notes.tmp diff (deleted untracked file)");
  assert.ok(!turn.text.includes("+export const version = 2;"), "the model text carries no diff");
  await inlineDiffs.first().locator("summary").click();
  await page.screenshot({ path: join(base, "changed-files.png") });
  await list.getByRole("button", { name: "Open diff for src/app.ts" }).click();
  const diffTab = page.locator('[role=tab][data-side-pane-tab-id^="code-viewer:"]').filter({ hasText: "Shell command changes: app.ts" }).first();
  await diffTab.waitFor({ timeout: 20_000 });
  // The diff view in the side pane (the tool card's own collapsed copy is hidden, so only a visible match counts).
  await page.getByText("export const version = 2;").filter({ visible: true }).first().waitFor({ timeout: 20_000 });
  await page.getByText("export const version = 1;").filter({ visible: true }).first().waitFor({ timeout: 20_000 });
  await page.screenshot({ path: join(base, "opened.png") });
  report.checks.push("1392: the Bash tool result listed the three changes under 'Files changed during this command', each with its automatic content diff (the model text names only); Open diff for src/app.ts opened 'Shell command changes: app.ts' in the side pane's diff view with the old and new lines");
  // The task Walkthrough counts the discovered changes (names only, +0 −0), so it never says
  // "No file changes" while the card lists them (specs/shell-command-diffs.md).
  // The turn's "Activity & checks" card (TaskWalkthroughCard) carries the Walkthrough summary.
  const summary = page.getByTestId("task-walkthrough-summary").first();
  await summary.waitFor({ timeout: 30_000 });
  report.walkthroughLine = (await summary.innerText()).trim();
  assert.match(report.walkthroughLine, /^2 files changed · 1 command\b/u);
  report.checks.push(`1392: the Walkthrough summary ("Activity & checks") reads "${report.walkthroughLine}" (modified and added paths counted; the deleted one is not a file to review)`);
  assert.deepEqual(s.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  await page.screenshot({ path: join(base, "failure.png") }).catch(() => {});
  throw error;
} finally {
  await s.close();
  model.close();
  await writeFile(join(base, "receipt.json"), JSON.stringify(report, null, 2));
  console.log("RECEIPT", join(base, "receipt.json"), JSON.stringify(report, null, 1));
}
if (!report.passed) process.exitCode = 1;
