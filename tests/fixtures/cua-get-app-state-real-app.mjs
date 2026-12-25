// CUA04 reproduction (row 777): get_app_state against a real Orvlet window, through the helper built
// from the previous source and the repaired one. Reads the current Accessibility/Screen Recording
// grants only (no prompt). The target is this run's own isolated Orvlet window.
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { realpathSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, root, startScriptedModel } from "./desktop-session.mjs";
import { probeGetAppState } from "./cua-get-app-state-probe.mjs";

const base = realpathSync(await mkdtemp(join(tmpdir(), "orvlet-cua-probe-")));
const repo = join(base, "proj");
await mkdir(repo);
const helpers = {
  previous: join(root, "scratch/cu-old/orvlet-computer-use-old"),
  repaired: join(root, "packages/desktop/resources/computer-use/orvlet-computer-use"),
};
for (const path of Object.values(helpers)) if (!existsSync(path)) throw new Error(`missing helper ${path}`);
const model = await startScriptedModel(() => undefined);
const s = await launchDesktop({ modelPort: model.port, workspaces: [repo], name: "cua-probe" });
const report = { base, runs: [] };
try {
  // A realistic window: a finished turn, the side pane with several tabs, Settings opened and closed.
  await s.page.getByTestId("v4-composer-input").click();
  await s.page.keyboard.type("hello");
  await s.page.keyboard.press("Enter");
  await delay(3000);
  await s.page.getByTestId("side-pane-toggle").click();
  await s.page.getByText("Review", { exact: true }).first().click();
  await delay(1000);
  const pid = s.app.process().pid;
  report.pid = pid;
  for (const round of [1, 2]) {
    for (const [name, path] of Object.entries(helpers)) {
      const result = await probeGetAppState(path, pid, { timeoutMs: 30_000 });
      report.runs.push({ round, helper: name, ...result });
      console.log(round, name, JSON.stringify({ ...result, phases: undefined }));
      await delay(500);
    }
  }
} finally {
  await s.close();
  model.close();
  await writeFile(join(base, "receipt.json"), JSON.stringify(report, null, 2));
  console.log("RECEIPT", join(base, "receipt.json"));
}
