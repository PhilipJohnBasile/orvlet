// Real Electron acceptance for the remote workspace route contract (specs/ssh-remote-workspaces.md,
// "Route contract"): the source desktop app connects through its SSH dialog to an unprivileged
// loopback sshd with its own HOME and keys, runs a task there that writes an HTML artifact, and then
// uses the services the renderer takes from the remote connection: artifact versions, a review
// comment, an inline audio media preview, and Settings > Media
// (media jobs, finishing, video projects). Each must be answered by the remote Host; before the
// window Host registered them every call failed with an unknown channel.
// Run through scripts/verify-remote-workspace-service-routes.mjs (ORVLET_ACCEPT_REMOTE=1).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { requestText, startScriptedModel } from "../../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";
import { launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";
import { connectRemoteWorkspace, remoteProcessEvidence, startLanRelay, startRemoteWorkspace, stopRemoteWorkspace } from "./remote-workspace-acceptance-helpers.mjs";

const ARTIFACT_MARKER = "REMOTE_ROUTE_ARTIFACT_51c7";
const COMMENT_MARKER = "REMOTE_ROUTE_COMMENT_9e02";
let sshd;
let wrote = false;
const model = await startScriptedModel(() => {
  if (!wrote && sshd) {
    wrote = true;
    return {
      toolCall: {
        name: "Write",
        arguments: {
          file_path: join(sshd.workspace, "report.html"),
          content: `<!doctype html><meta charset="utf-8"><title>Report</title><h1>Remote report ${ARTIFACT_MARKER}</h1>`,
        },
      },
    };
  }
  return { text: "Remote artifact is ready." };
});
const relay = await startLanRelay(model.port);
const fixture = await createAcpHome(relay.port, undefined, { modelHost: relay.host });
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
const output = await mkdtemp(join(tmpdir(), "orvlet-remote-routes-"));
const local = join(fixture.home, "local project");
await mkdir(local);
await writeFile(
  join(fixture.home, ".orvlet/v2/setting.json"),
  JSON.stringify({
    desktopChromiumHardwareAccelerationEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: local, workspacePurpose: "project" }],
    recentProjects: [local],
  }),
);
const report = { directory: fixture.home, output, checks: [], errors: [], passed: false };
let desktop;
let page;
const check = (name, extra = {}) => {
  report.checks.push({ name, ...extra });
  console.log(`ok - ${name}`);
};
const vis = (id) => page.locator(`[data-testid="${id}"]:visible`).first();

/** One second of 8 kHz mono silence. */
function wav() {
  const samples = 8000;
  const buffer = Buffer.alloc(44 + samples * 2);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + samples * 2, 4);
  buffer.write("WAVEfmt ", 8, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(8000, 24);
  buffer.writeUInt32LE(16000, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(samples * 2, 40);
  return buffer;
}

async function filesUnder(dir) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true }).catch(() => [])) {
    if (entry.isFile()) found.push(join(entry.parentPath ?? entry.path, entry.name));
  }
  return found;
}
async function storeHolds(dir, marker) {
  for (const file of await filesUnder(dir)) {
    if ((await readFile(file)).toString("latin1").includes(marker)) return true;
  }
  return false;
}
async function approveTool() {
  const panel = page.getByTestId("permission-panel");
  await panel.waitFor({ timeout: 90_000 });
  await page.locator('[data-testid="permission-panel"][data-approval-keys="armed"]').waitFor({ timeout: 30_000 });
  const option = panel.locator('[data-permission-option-kind="allowOnce"]');
  await option.focus();
  await option.press("Enter");
  await panel.waitFor({ state: "hidden" });
}
async function openMedia(tab) {
  if (!(await page.getByTestId("media-section").count())) {
    await page.getByTestId("task-settings-button").click();
    await page.getByRole("button", { name: "Media", exact: true }).click();
  }
  await page.getByTestId(`media-tab-${tab}`).click();
}
const CHANNEL_FAILURE = /unknown channel|channel .* (?:not found|timed out)|remote host; its own Host/iu;

try {
  console.log(`Remote service routes acceptance directory: ${fixture.home} (sshd output ${output})`);
  sshd = await startRemoteWorkspace({ output, files: { "media/tone.wav": "" } });
  await writeFile(join(sshd.workspace, "media/tone.wav"), wav());
  desktop = await launchDesktop(fixture, "Orvlet remote service routes acceptance");
  page = desktop.page;
  page.on("pageerror", (error) => report.errors.push(error.message));
  report.remoteIdentity = await connectRemoteWorkspace(page, sshd, fixture.home, output);
  const trustProject = page.getByRole("button", { name: "Trust", exact: true });
  if (await trustProject.waitFor({ timeout: 15_000 }).then(() => true, () => false)) await trustProject.click();
  check("The real SSH dialog connects and persists the remote workspace identity", report.remoteIdentity);

  // A remote task writes an HTML artifact into the remote workspace.
  const composer = page.getByTestId("v4-composer-input").first();
  await composer.waitFor({ timeout: 60_000 });
  await waitFor(() => composer.isEditable(), "remote composer ready", 60_000);
  await composer.fill("Write the report page.");
  await composer.press("Escape");
  await waitFor(() => page.getByTestId("v4-composer-send").first().isEnabled(), "send enabled (remote model available)", 90_000);
  await page.getByTestId("v4-composer-send").first().click();
  await approveTool();
  await page.getByText("Remote artifact is ready.", { exact: true }).waitFor({ timeout: 120_000 });
  assert.ok(JSON.stringify(model.turnRequests[0]).includes(sshd.workspace) || requestText(model.turnRequests[0]).includes(sshd.workspace), "the turn runs in the remote workspace");
  report.remoteProcesses = await remoteProcessEvidence(sshd);
  assert.ok(report.remoteProcesses.remoteServer, "a remote Host runs under the sshd HOME");
  check("A remote task wrote report.html in the remote workspace", { remoteProcesses: report.remoteProcesses });

  // Artifact versions: captured and stored by the remote Host.
  const remoteData = join(sshd.home, ".orvlet");
  const localData = join(fixture.home, ".orvlet");
  if (!(await page.getByTestId("open-artifact").count())) await page.locator('[data-testid^="chat-assistant-history-trigger"]').first().click().catch(() => {});
  await page.getByTestId("open-artifact").first().waitFor({ timeout: 30_000 });
  await page.getByTestId("open-artifact").first().click();
  await vis("artifact-view").waitFor({ timeout: 30_000 });
  await waitFor(() => storeHolds(join(remoteData, "artifacts/v1"), ARTIFACT_MARKER), "artifact version in the remote Host store", 60_000);
  assert.equal(await storeHolds(join(localData, "artifacts/v1"), ARTIFACT_MARKER), false, "the Local Host stored no version");
  await page.screenshot({ path: join(output, "remote-artifact.png") });
  check("Opening the artifact captures its version in the REMOTE Host's artifact store, not the Local Host's");

  // Review comments: kept by the remote Host.
  await vis("artifact-comment").click();
  await vis("review-comment-field").fill(`Check the heading ${COMMENT_MARKER}`);
  await vis("review-comment-save").click();
  await waitFor(() => storeHolds(join(remoteData, "review-comments/v1"), COMMENT_MARKER), "comment in the remote Host store", 60_000);
  assert.equal(await storeHolds(join(localData, "review-comments/v1"), COMMENT_MARKER), false, "the Local Host stored no comment");
  check("A review comment on the remote artifact is saved in the REMOTE Host's review-comment store");

  // Media preview: the remote Host's inline preview (a blob: URL within the renderer's media policy).
  if (!(await page.getByRole("treeitem").filter({ hasText: "tone.wav" }).count())) {
    if (!(await page.getByRole("treeitem").count())) {
      const project = page.locator('[data-testid^="workspace-item-"]').filter({ hasText: "remote-clip-project" }).first();
      await project.hover();
      await project.getByRole("button", { name: "Show files", exact: true }).click();
    }
    await page.getByRole("treeitem").filter({ hasText: "media" }).first().click();
  }
  await page.getByRole("treeitem").filter({ hasText: "tone.wav" }).first().click();
  const audio = page.locator("audio").last();
  await audio.waitFor({ timeout: 30_000 });
  await waitFor(() => audio.evaluate((el) => el.readyState >= 1), "remote audio metadata", 30_000);
  const audioState = await audio.evaluate((el) => ({ src: el.currentSrc || el.src, duration: el.duration }));
  assert.match(audioState.src, /^blob:/u, `inline preview URL: ${audioState.src}`);
  assert.ok(Math.abs(audioState.duration - 1) < 0.05, `duration ${audioState.duration}`);
  await page.screenshot({ path: join(output, "remote-audio-preview.png") });
  check("A remote audio file previews inline from the remote Host", { src: "blob:<id>", duration: audioState.duration });

  // Settings > Media on the remote workspace: each tab is answered by the remote Host.
  await openMedia("create");
  await vis("media-create").waitFor({ timeout: 30_000 });
  await waitFor(async () => (await vis("media-jobs-empty").count()) > 0 || (await vis("media-error").count()) > 0, "media jobs listed", 30_000);
  const createError = (await vis("media-error").count()) ? await vis("media-error").innerText() : "";
  assert.equal(createError, "", `media creation error: ${createError}`);
  check("Media > Create lists the remote Host's routes and jobs");

  await openMedia("finish");
  await vis("finish-route-select").waitFor({ timeout: 30_000 });
  const finishError = (await vis("finish-error").count()) ? await vis("finish-error").innerText() : "";
  assert.doesNotMatch(finishError, CHANNEL_FAILURE, `finishing error: ${finishError}`);
  check("Media > Finish lists the remote Host's finishing routes", { error: finishError || null });

  await openMedia("video");
  await vis("video-project-dir").fill("video");
  await vis("video-open").click();
  // A missing project offers "New video project"; Create runs `orvlet video` on the remote Host.
  await vis("video-title").waitFor({ timeout: 60_000 });
  await vis("video-title").fill("Remote film");
  await vis("video-create").click();
  await waitFor(async () => (await vis("video-summary").count()) > 0 || (await vis("video-error").count()) > 0, "video project created", 120_000);
  const videoText = await vis("media-video").innerText();
  assert.doesNotMatch(videoText, CHANNEL_FAILURE, videoText);
  assert.equal(await vis("video-error").count(), 0, videoText);
  const remoteProject = await readFile(join(sshd.workspace, "video", "video-project.json"), "utf8");
  assert.match(remoteProject, /Remote film/u);
  assert.equal(await readFile(join(local, "video", "video-project.json"), "utf8").then(() => true, () => false), false);
  await page.screenshot({ path: join(output, "remote-media-video.png") });
  check("Media > Video projects creates video/video-project.json in the REMOTE workspace through the remote Host's orvlet video command", { text: videoText.slice(0, 300) });

  assert.deepEqual(report.errors, [], "no renderer page errors");
  report.passed = true;
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  await page?.screenshot({ path: join(output, "failure.png"), fullPage: true }).catch(() => {});
  process.exitCode = 1;
} finally {
  if (desktop) await quitDesktop(desktop.app).catch(() => {});
  try {
    process.kill(-desktop?.app.process().pid, "SIGKILL");
  } catch {}
  await stopRemoteWorkspace(sshd, output);
  await relay.close();
  report.relayRefusedForeignConnections = relay.refused();
  await model.close();
  report.limitations =
    "The SSH host is this Mac (unprivileged loopback sshd, separate HOME and keys); not a Linux host or a real network. Source Electron app, scripted loopback model. Move to runner is not exercised (window-Host service, unchanged).";
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
}
