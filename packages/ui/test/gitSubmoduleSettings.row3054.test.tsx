import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { createSettingService } from "../../services/src/setting/settingService.js";
import { GitSubmoduleInitSettings } from "../src/settings/GitSubmoduleInitSettings.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

testDom.window.HTMLElement.prototype.scrollIntoView = () => {};

test("row 3054: real controls persist global and remote-identity overrides without resetting other data", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-submodule-ui-"));
  const previous = process.env.ORVLET_DESKTOP_HOME_DIR;
  process.env.ORVLET_DESKTOP_HOME_DIR = home;
  const root = createRoot(testDom.window.document.getElementById("root")!);
  const identity = "remote:ssh:host:/same";
  const file = join(home, ".orvlet/v2/setting.json");
  await mkdir(join(home, ".orvlet/v2"), { recursive: true });
  await writeFile(file, JSON.stringify({ recentProjects: ["/keep"], futureKey: { keep: true }, gitWorkflow: { worktreeBranchPrefix: "keep/", initSubmodulesForNewWorktrees: true, submoduleInitForNewWorktrees: { mode: "recursive", projects: { "/same": { mode: "skip" } } } } }));
  const service = createSettingService();
  let saves = 0;
  let stored = (await service.get()).gitWorkflow!;
  function Harness() {
    const [value, setValue] = useState(stored);
    return <GitSubmoduleInitSettings stored={value} saving={false} workspacePath="/same" workspaceIdentity={` ${identity} `} save={async (patch) => {
      await service.update({ gitWorkflow: { ...value, ...patch } });
      stored = (await createSettingService().get()).gitWorkflow!;
      setValue(stored);
      saves += 1;
    }} />;
  }
  async function select(testId: string, label: string) {
    const expectedSaves = saves + 1;
    const trigger = testDom.window.document.querySelector(`[data-testid="${testId}"]`)!;
    await act(async () => trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    const option = [...testDom.window.document.querySelectorAll('[role="option"]')].find((node) => node.textContent?.trim() === label);
    assert.ok(option, `option ${label}`);
    await act(async () => option.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
    for (let i = 0; i < 200 && saves < expectedSaves; i += 1) {
      await act(async () => { await new Promise((done) => setTimeout(done, 10)); });
    }
    assert.equal(saves, expectedSaves, "settings write completed");
  }
  try {
    await act(async () => root.render(<OrvletIntlProvider><Harness /></OrvletIntlProvider>));
    await select("settings-git-submodule-init-mode", "Top level only");
    assert.equal(stored.submoduleInitForNewWorktrees?.mode, "top-level");
    await select("settings-git-submodule-init-project", "Recursive");
    assert.equal(stored.submoduleInitForNewWorktrees?.projects?.[identity]?.mode, "recursive");
    assert.equal(stored.submoduleInitForNewWorktrees?.projects?.["/same"]?.mode, "skip");
    await select("settings-git-submodule-init-project", "Inherit");
    assert.equal(stored.submoduleInitForNewWorktrees?.projects?.[identity], undefined);
    await select("settings-git-submodule-init-mode", "Skip");
    assert.equal(stored.submoduleInitForNewWorktrees?.mode, "skip");
    const written = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual(written.recentProjects, ["/keep"]);
    assert.deepEqual(written.futureKey, { keep: true });
    assert.equal(written.gitWorkflow.worktreeBranchPrefix, "keep/");
    assert.equal(written.gitWorkflow.initSubmodulesForNewWorktrees, undefined);
  } finally {
    await act(async () => root.unmount());
    if (previous === undefined) delete process.env.ORVLET_DESKTOP_HOME_DIR; else process.env.ORVLET_DESKTOP_HOME_DIR = previous;
    await rm(home, { recursive: true, force: true });
  }
});
