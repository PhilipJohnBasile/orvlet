// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Shared launcher for the row 1509, 1513 and 1534 Electron acceptance fixtures
// (specs/role-budget-administration.md, specs/guardian-learner-profiles.md, specs/lesson-sessions.md):
// the source app on a disposable home and profile with the mock keychain, its own Local Host and
// agent, a provider pointing at the given loopback model, a command-palette helper, and pinned
// member clients for the LAN member relay. Everything binds 127.0.0.1.
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { useModelId } from "../../apps/orvlet-cli/packages/bootstrap/test/memory-rag-scenario.ts";
import { parseCollabInvitation, PeerHttpError, pinnedRequest } from "../../packages/desktop/src/main/collab/collabPeerClient.ts";
import { MODEL_ALIAS } from "./local-engine-endpoint.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");

export async function waitFor(read, label, milliseconds = 25_000) {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) {
    if (await read()) return;
    await delay(100);
  }
  throw Error(`Timed out: ${label}`);
}

/** A device on the LAN member relay: the pinned invitation and its bearer token. */
export class RelayMember {
  constructor(invitationText) {
    const parsed = parseCollabInvitation(invitationText.trim());
    if (!parsed.ok) throw new Error("not a pinned invitation");
    this.invitation = parsed.invitation;
    this.token = null;
  }
  async join() {
    const result = await pinnedRequest(this.invitation, { method: "POST", path: "join", body: { code: this.invitation.code } });
    this.token = String(result.token);
    this.ref = String(result.member.ref);
    this.name = String(result.member.name);
    return result;
  }
  get(path) {
    return pinnedRequest(this.invitation, { method: "GET", path, token: this.token, timeoutMs: 40_000 });
  }
  post(path, body) {
    return pinnedRequest(this.invitation, { method: "POST", path, token: this.token, body, timeoutMs: 40_000 });
  }
  async status(run) {
    try {
      await run();
      return 200;
    } catch (error) {
      if (error instanceof PeerHttpError) return error.status;
      throw error;
    }
  }
}

/**
 * Starts the app. `model` is a loopback model ({ port }); `real` selects the compact profile and the
 * engine alias for a real local model. `settings` are merged into setting.json.
 */
export async function launchPolicyApp({ model, real, name, settings = {}, prepare, reuse }) {
  // `reuse` is an earlier session of this fixture: the same disposable home and profile (a restart).
  const fixture = reuse?.fixture ?? (await createAcpHome(model.port, undefined, real ? { modelProperties: { promptProfile: "compact", contextWindow: 32_768 } } : {}));
  if (real && !reuse) await useModelId(fixture, MODEL_ALIAS);
  const directory = fixture.home;
  const workspace = fixture.workspace;
  await mkdir(workspace, { recursive: true });
  if (prepare && !reuse) await prepare({ directory, workspace });
  if (!reuse) await writeFile(
    join(directory, ".orvlet/v2/setting.json"),
    JSON.stringify({
      desktopChromiumHardwareAccelerationEnabled: false,
      settingsSyncFirstRunPromptHandled: true,
      computerUseEnabled: false,
      lastWorkspaceSession: [{ kind: "local", workspacePath: workspace, workspacePurpose: "project" }],
      recentProjects: [workspace],
      ...settings,
    }),
  );
  const logs = [];
  const errors = [];
  const app = await _electron.launch({
    executablePath: require("electron"),
    args: ["--use-mock-keychain", "--disable-gpu", join(root, "packages/desktop/out/main/index.js")],
    env: {
      ...fixture.env,
      ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1",
      ORVLET_DESKTOP_HOME_DIR: directory,
      ORVLET_DESKTOP_USER_DATA_DIR: join(directory, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `${name} ${process.pid}`,
      ORVLET_HOME: join(directory, ".orvlet"),
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 180_000,
  });
  const pid = app.process().pid;
  const kill = () => {
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, "SIGKILL");
      } catch {
        // already gone
      }
    }
  };
  process.once("exit", kill);
  app.process().stdout.on("data", (value) => logs.push(String(value)));
  app.process().stderr.on("data", (value) => logs.push(String(value)));
  await waitFor(() => app.windows().some((w) => w.url().startsWith("file:")), "main window", 120_000);
  const page = app.windows().find((w) => w.url().startsWith("file:"));
  page.on("pageerror", (error) => errors.push(error.message));
  const composer = page.getByTestId("v4-composer-input");
  await composer.waitFor({ timeout: 90_000 });
  await waitFor(() => composer.isEditable(), "composer ready");
  const palette = async (text, label) => {
    await page.keyboard.press("Meta+k");
    const search = page.getByPlaceholder("Search actions, tasks, or files");
    await search.waitFor({ timeout: 10_000 });
    await search.fill(text);
    await page.getByText(label, { exact: true }).click();
  };
  const send = async (text) => {
    await composer.fill(text);
    await composer.press("Escape");
    await page.getByTestId("v4-composer-send").click();
  };
  const quit = async () => {
    const child = app.process();
    void app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, "quit", 20_000).catch(() => {});
    kill();
    process.off("exit", kill);
  };
  const shot = async (label) => {
    const path = join(directory, `${label}.png`);
    await page.screenshot({ path });
    return path;
  };
  return { app, page, fixture, directory, workspace, logs, errors, palette, send, quit, kill, shot, composer };
}
