// Real Electron acceptance for row 2371 (specs/session-tab-drag-reference.md): dragging a session from the
// task list into the composer inserts a task:// reference to it (a session of the same workspace only).
// Run: lane.sh app <who> -- pnpm exec tsx tests/session-drag-reference.row2371.electron.mjs --out <dir>
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAcpHome } from "../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";
import { helpers as pageHelpers } from "./fixtures/composer-v508-helpers.mjs";

const outArg = process.argv.indexOf("--out");
const output = process.env.ORVLET_TEST_OUT_DIR || (outArg > 0 ? process.argv[outArg + 1] : "/tmp/orvlet-row2371");
await mkdir(output, { recursive: true });
const report = { row: 2371, checks: [], errors: [], screenshots: [] };
const model = await startScriptedModel((text, _body, offersTools) => {
  if (!offersTools) return { text: text.includes("second task hello") ? "Second task" : "First task" };
  return { text: text.includes("second task hello") ? "Second task reply." : "First task reply." };
});
let desktop;
try {
  const fixture = await createAcpHome(model.port);
  await writeFile(
    join(fixture.home, ".orvlet/v2/setting.json"),
    JSON.stringify({
      chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true, computerUseEnabled: false,
      browserUseChromeEnabled: false, voiceInputEnabled: false, voiceWakeWordEnabled: false, companionPetEnabled: false,
      orvletEngineKeepRunning: false,
      lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
      recentProjects: [fixture.workspace],
    }),
  );
  desktop = await launchDesktop({ modelPort: model.port, executablePath: process.env.ORVLET_PACKAGED_EXECUTABLE, name: "row2371",
    reuseFixture: fixture, watchdogMs: 400_000, extraEnv: { ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1" } });
  const { page } = desktop;
  const h = pageHelpers(page, { output, report, home: desktop.home });
  await h.send("first task hello", "First task reply.");
  await page.getByTestId("conversation-new-task").filter({ visible: true }).first().click();
  await h.send("second task hello", "Second task reply.");
  const item = page.locator('[data-testid^="task-item-"]').filter({ hasText: /First task/u }).first();
  await item.waitFor({ timeout: 20_000 });
  // Chromium's synthesized drag does not reliably reach a custom-MIME drop in Electron; run the real handlers with one shared
  // DataTransfer: dragstart on the task row (the source fills it), then dragover and drop on the composer (the sink reads it).
  const dragged = await item.evaluate((row) => {
    const dt = new DataTransfer();
    row.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }));
    window.__row2371dt = dt;
    return { types: Array.from(dt.types), tab: dt.getData("application/x-orvlet-session-tab") };
  });
  report.dragPayload = dragged.tab;
  report.fixtureWorkspace = fixture.workspace;
  report.dragTypes = dragged.types;
  assert.ok(dragged.types.includes("application/x-orvlet-session-tab"), `the task row sets the session drag payload: ${JSON.stringify(dragged.types)}`);
  report.composerProps = await h.input.evaluate((el) => {
    const key = Object.keys(el).find((name) => name.startsWith("__reactFiber$"));
    for (let fiber = key ? el[key] : null; fiber; fiber = fiber.return) {
      const props = fiber.memoizedProps;
      if (props && typeof props === "object" && "workspacePath" in props) return { workspacePath: props.workspacePath, workspaceIdentity: props.workspaceIdentity ?? null, component: fiber.type?.name ?? String(fiber.type).slice(0, 40) };
    }
    return null;
  });
  const dropOnComposer = () =>
    h.input.evaluate((composer) => {
      const dt = window.__row2371dt;
      for (const type of ["dragenter", "dragover", "drop"]) composer.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
    });
  // The new task started in the scratch workspace, the dragged session belongs to the project: that drop is refused with a notice.
  await dropOnComposer();
  await page.waitForTimeout(800);
  report.toasts = await page.locator("[data-sonner-toast], [role=\"status\"]").allInnerTexts().catch(() => []);
  assert.ok(report.toasts.some((toast) => /another workspace/u.test(toast)), `a session of another workspace is refused with a notice: ${JSON.stringify(report.toasts)}`);
  assert.equal(await h.composerText(), "", "nothing was inserted for the other workspace");
  report.checks.push({ name: "a session of another workspace is refused with a notice and nothing is inserted" });
  // Back in the project's task, the same drag inserts the reference.
  await page.getByTestId("open-task-tab-strip").getByRole("tab", { name: /First task|Fixture title/u }).first().click();
  await h.timeline().getByText("First task reply.").first().waitFor({ timeout: 15_000 });
  await dropOnComposer();
  const text = await h.waitText((value) => /First task/u.test(value), "the dropped reference");
  report.composerText = text;
  await h.shot("reference-inserted");
  assert.match(text, /First task/u, `the reference names the dragged session: ${JSON.stringify(text)}`);
  const hasReferenceLink = await page.getByTestId("v4-composer-input").locator("a, [data-lexical-text]").count();
  report.checks.push({ name: "dragging a session from the task list into the composer inserts its reference", composerText: text, nodes: hasReferenceLink });
  assert.deepEqual(desktop.pageErrors, []);
} catch (error) {
  report.errors.push(error.stack || String(error));
  if (desktop) await desktop.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
} finally {
  if (desktop) await desktop.close();
  model.close();
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
  if (report.errors.length) { console.error(report.errors.join("\n")); process.exitCode = 1; }
}
