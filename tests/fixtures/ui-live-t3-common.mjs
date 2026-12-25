// Shared helpers of the Dec 11 ui-live-t3 batch fixtures (rows 3287-3307, 3203, 3401-3404): soft checks that record a
// pass or a failure per clause (so one queued app run reports every clause), tree navigation and asset generation.
// Real source Electron, disposable profile, scripted loopback model; nothing here touches the owner's profile.
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { runRealApp } from "./trd-real-app-common.mjs";

export const run = promisify(execFile);

/** Records one clause as passed or failed without stopping the run; the fixture fails at the end if any clause failed. */
export function createClauses({ check, directory, name, page }) {
  const results = [];
  return {
    results,
    async clause(row, text, body) {
      try {
        const detail = await body();
        results.push({ row, text, passed: true, ...(detail ? { detail } : {}) });
        await check(`row ${row}: ${text}`, detail ? { detail } : undefined);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const slug = `fail-${row}-${results.length}`;
        let pageText = "";
        if (page) {
          await page.screenshot({ path: join(directory, `${slug}.png`), timeout: 10_000 }).catch(() => {});
          pageText = (await page.locator("body").innerText({ timeout: 5_000 }).catch(() => "")).slice(0, 2500);
        }
        results.push({ row, text, passed: false, error: message.slice(0, 1200), ...(pageText ? { pageText } : {}) });
        console.log(`[${name}] FAIL row ${row}: ${text}\n  ${message.slice(0, 400)}`);
        await writeFile(join(directory, "clauses.json"), JSON.stringify(results, null, 2));
      }
    },
    async finish() {
      await writeFile(join(directory, "clauses.json"), JSON.stringify(results, null, 2));
      const failed = results.filter((entry) => !entry.passed);
      if (failed.length > 0) throw new Error(`${failed.length} clause(s) failed: ${failed.map((entry) => `${entry.row}:${entry.text}`).join("; ")}`);
    },
  };
}

/** Shows the project's file tree and opens one root-level file in the preview pane. */
export async function openTreeFile(page, workspace, fileName, { firstOpen: _firstOpen = false } = {}) {
  // Sending a chat message returns the sidebar from the file tree to the task list, so the tree is shown again whenever the
  // wanted file is not in it. The "Show files" control toggles, so it is clicked at most once per attempt and the result is awaited.
  const item = page.getByRole("treeitem").filter({ hasText: fileName }).first();
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (await item.isVisible().catch(() => false)) break;
    const project = page.getByTestId(`workspace-item-${workspace}`);
    if (await project.isVisible().catch(() => false)) {
      await project.hover();
      await project.getByRole("button", { name: "Show files", exact: true }).click({ timeout: 10_000 }).catch(() => {});
    }
    await item.waitFor({ timeout: 8_000 }).catch(() => {});
  }
  await item.waitFor({ timeout: 20_000 });
  await item.click();
}

export async function sendScriptedMessage(page, text) {
  const composer = page.getByTestId("v4-composer-input").filter({ visible: true }).first();
  await composer.fill(text);
  await composer.press("Escape");
  await page.getByTestId("v4-composer-send").filter({ visible: true }).first().click();
}

export async function writeBinary(path, bytes) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes);
}

/** Builds a zip with `zip -X` (mimetype stored first when present) from a map of entry name to content. */
export async function makeZip(zipPath, directory, entries, { mimetype } = {}) {
  await mkdir(directory, { recursive: true });
  for (const [name, content] of Object.entries(entries)) {
    await mkdir(dirname(join(directory, name)), { recursive: true });
    await writeFile(join(directory, name), content);
  }
  if (mimetype) {
    await writeFile(join(directory, "mimetype"), mimetype);
    await run("zip", ["-X0", zipPath, "mimetype"], { cwd: directory });
  }
  const rest = Object.keys(entries);
  await run("zip", ["-Xr", zipPath, ...rest], { cwd: directory });
}

export { runRealApp };
