// Rows 3068 and 3063 in the peer-environments fixture: the other machine paired with diagnostics:read shows its own usage
// figures, and grouped checkouts (a project open on this Mac and two other machines) gate the shared label on operate
// permission everywhere. Split from the main fixture file so each stays under the line limit.
import assert from "node:assert/strict";
import "./app-tree-guard.mjs";
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

/** Row 3068: this Mac's own native agent history (Claude Code format) under the fixture home: 1,000 input + 234 output tokens. */
export async function seedNativeHistory(home) {
  await mkdir(join(home, ".claude", "projects", "row3068"), { recursive: true });
  await writeFile(join(home, ".claude", "projects", "row3068", "a.jsonl"), JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), requestId: "r1", message: { id: "m1", model: "claude-fixture", usage: { input_tokens: 1000, output_tokens: 234 } } }) + "\n");
}

/** Row 3068: the other host's own native agent history under ITS home: 1,500 input + 500 output = 2,000 tokens. */
export async function seedPeerNativeHistory(home) {
  await mkdir(join(home, ".claude", "projects", "row3068-peer"), { recursive: true });
  await writeFile(join(home, ".claude", "projects", "row3068-peer", "b.jsonl"), JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), requestId: "r2", message: { id: "m2", model: "claude-fixture", usage: { input_tokens: 1500, output_tokens: 500 } } }) + "\n");
}

/** Row 3065: the project is a Git repository (with a second branch) so a branch or worktree can be chosen for a draft. */
export async function initProjectRepository(workspace) {
  const git = (...args) => promisify(execFile)("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd: workspace });
  await writeFile(join(workspace, "README.md"), "# Disposable peer environments\n");
  await git("init", "-q", "-b", "main");
  await git("add", "README.md");
  await git("commit", "-q", "-m", "initial");
  await git("branch", "feature-3065");
}

export async function usageAndGroups({ page, check, waitFor, directory, linkPeer, peer, relay, linkPort }) {
  // --- Row 3068: pair the other machine with the diagnostics:read scope (what `orvlet remote pair --scope diagnostics:read` grants)
  // and show its own figures. The earlier link (Limited) is refused usage; this device pairing carries the scope.
  const usageBefore = await (async () => { await page.getByTestId("peer-usage-refresh").click(); return page.getByTestId("peer-usage-result").innerText(); })();
  assert.doesNotMatch(usageBefore, /Linked Mac \(usage\)/u);
  // The revoked link to the same host is still saved; pairing again with a host replaces its entry, so remove it first.
  const revokedCard = page.locator('div[data-testid^="peer-environment-"]', { hasText: "Revoked" }).first();
  if (await revokedCard.count()) {
    await revokedCard.locator('[data-testid^="peer-environment-remove-"]').first().click();
    await waitFor(async () => (await page.locator('div[data-testid^="peer-environment-"]', { hasText: "Revoked" }).count()) === 0, "the revoked link is removed", 15_000);
  }
  const scoped = await linkPeer.startPairing(["orchestration:read", "diagnostics:read"]);
  const scopedFingerprint = scoped.fingerprint.replace(/:/gu, "").toLowerCase();
  await page.getByTestId("peer-add-address").fill(`https://127.0.0.1:${linkPort}/#fp=${scopedFingerprint}`);
  await page.getByTestId("peer-add-code").fill(scoped.pairing.code.replace(/[^A-Za-z0-9]/gu, ""));
  await page.getByTestId("peer-add-name").fill("Linked Mac (usage)");
  await page.getByTestId("peer-add-link-access").click();
  await page.getByRole("option", { name: "Pair as a device" }).click();
  await page.getByTestId("peer-add").click();
  const usageCard = page.locator('div[data-testid^="peer-environment-"]', { hasText: "Linked Mac (usage)" }).first();
  await usageCard.waitFor({ timeout: 30_000 });
  const usageId = (await usageCard.getAttribute("data-testid")).replace("peer-environment-", "");
  const scopedDevice = linkPeer.getState().devices.find((device) => !device.link && device.name !== undefined && device.scopes?.includes("diagnostics:read"));
  assert.ok(scopedDevice, "the host lists a device paired with diagnostics:read");
  await page.getByTestId("peer-usage-filter").click();
  await page.getByRole("option", { name: "Linked Mac (usage)" }).click();
  // First look: this pairing is the first caller allowed to read the peer's usage, so its own reader
  // answers "scanning" (partial, dimmed, updating) while it reads its history files; later looks are final.
  await waitFor(async () => /still scanning: 1/u.test(await page.getByTestId("peer-usage-result").innerText()), "the peer's first answer (still scanning) is shown", 20_000);
  const scanningText = await page.getByTestId("peer-usage-result").innerText();
  const scanningUpdating = await page.getByTestId("peer-usage-result").getAttribute("data-updating");
  assert.equal(scanningUpdating, "true", "a scanning environment's figures are marked updating (dimmed)");
  assert.match(scanningText, /Partial.*still scanning: 1/u);
  await waitFor(async () => {
    await page.getByTestId("peer-usage-refresh").click();
    const text = await page.getByTestId("peer-usage-result").innerText();
    return /2,000 tokens/u.test(text) && !/still scanning/u.test(text);
  }, "the peer's own figures appear", 60_000);
  assert.equal(await page.getByTestId("peer-usage-result").getAttribute("data-updating"), "false");
  const peerFigures = await page.getByTestId("peer-usage-result").innerText();
  await page.screenshot({ path: join(directory, "peer-usage-figures.png") });
  check("row3068: the other machine paired with diagnostics:read shows its own figures (scanning and dimmed first, then 2,000 tokens from its own history files, filtered to that environment), without estimating", { scanningText, scanningUpdating, peerFigures, usageId });

  // --- Row 3063: grouped checkouts. The project "project" is open on this Mac and on both other machines; the one paired
  // with only orchestration:read/diagnostics:read blocks editing the shared label until it is removed from the group.
  relay.publishTasks(1, [], { startTargets: [{ workspace: "/Users/me/app", remote: false }], models: [] });
  await peer.setStartProjects([{ workspace: "/Users/me/app", remote: false, name: "project" }]);
  await page.getByTestId("peer-groups-refresh").scrollIntoViewIfNeeded();
  await page.getByTestId("peer-groups-refresh").click();
  const groupBox = page.getByTestId("peer-group-project");
  await groupBox.waitFor({ timeout: 30_000 });
  assert.equal(await groupBox.getAttribute("data-can-edit"), "false");
  const members = await groupBox.getByTestId("peer-group-members").innerText();
  assert.match(members, /This Mac/u);
  assert.match(members, /Linked Mac \(usage\) \(cannot operate\)/u);
  assert.match(await groupBox.getByTestId("peer-group-reason").innerText(), /missing on Linked Mac \(usage\)/u);
  assert.equal(await groupBox.getByTestId("peer-group-save").isDisabled(), true);
  await page.screenshot({ path: join(directory, "group-blocked.png") });
  check("row3063: a grouped checkout whose member machine lacks orchestration:operate shows who lacks it and cannot be edited", { members });
  await page.getByTestId(`peer-environment-remove-${usageId}`).click();
  await waitFor(async () => { await page.getByTestId("peer-groups-refresh").click(); return (await page.getByTestId("peer-group-project").getAttribute("data-can-edit")) === "true"; }, "the group becomes editable without the read-only member", 30_000);
  await page.getByTestId("peer-group-project").getByTestId("peer-group-label").fill("Shared checkout");
  await page.getByTestId("peer-group-project").getByTestId("peer-group-save").click();
  await page.getByText("Shared checkout (project)", { exact: false }).first().waitFor({ timeout: 20_000 });
  await page.screenshot({ path: join(directory, "group-saved.png") });
  check("row3063: with operate on every member the shared label saves and shows");
}
