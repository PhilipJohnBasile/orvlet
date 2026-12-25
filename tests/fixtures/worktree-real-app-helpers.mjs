// Shared harness for the source-desktop worktree/stack acceptance fixtures (rows 1427, 1443, 1447):
// a disposable home and repository, hardened Git for fixture commands, a fake `gh` that refuses
// every call, one Electron process group that is always killed, and a recursive entry watch over
// the user's checkouts so any app-created transient file in a project or worktree is reported.
import assert from "node:assert/strict";
import { packagedLaunch } from "./desktop-acceptance-helpers.mjs";
import { execFile } from "node:child_process";
import { watch } from "node:fs";
import { chmod, mkdir, realpath, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const exec = promisify(execFile);
export const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");

const FIXTURE_IDENTITY = {
  GIT_AUTHOR_NAME: "Worktree Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Worktree Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

/** A disposable home, a project repository and a refusing `gh` first on PATH. `homeOptions` goes to createAcpHome (for example modelProperties). */
export async function createWorktreeFixture(modelPort = 1, homeOptions = {}) {
  const fixture = await createAcpHome(modelPort, undefined, homeOptions);
  const bin = join(fixture.home, "fake-bin");
  await mkdir(bin, { recursive: true });
  const ghLog = join(fixture.home, "fake-gh.log");
  // Never reaches GitHub: every call is logged and refused.
  await writeFile(
    join(bin, "gh"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${ghLog}'\necho 'fake gh: network disabled in this fixture' >&2\nexit 1\n`,
  );
  await chmod(join(bin, "gh"), 0o755);
  fixture.env.PATH = `${bin}:${fixture.env.PATH}`;
  fixture.env.GIT_TERMINAL_PROMPT = "0";
  fixture.ghLog = ghLog;
  // macOS temporary folders are links (/var -> /private/var). Use one real spelling everywhere so the
  // app's data root and the user's paths agree, as they do for an ordinary home folder.
  const original = fixture.home;
  fixture.home = await realpath(fixture.home);
  fixture.workspace = await realpath(fixture.workspace);
  for (const [name, value] of Object.entries(fixture.env)) {
    if (typeof value === "string" && value.startsWith(original)) fixture.env[name] = fixture.home + value.slice(original.length);
  }
  return fixture;
}

/** Fixture-side Git: no global/system config, no hooks, no signing, no prompts. */
export function fixtureGit(fixture) {
  return async (cwd, ...args) =>
    (
      await exec(
        "git",
        ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "core.fsmonitor=false", ...args],
        {
          cwd,
          timeout: 20_000,
          env: {
            ...fixture.env,
            ...FIXTURE_IDENTITY,
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_SYSTEM: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
          },
        },
      )
    ).stdout.trim();
}

export async function writeDesktopSettings(fixture, extra = {}) {
  await writeFile(
    join(fixture.home, ".orvlet/v2/setting.json"),
    JSON.stringify({
      chromiumHardwareAcceleration: false,
      settingsSyncFirstRunPromptHandled: true,
      lastWorkspaceSession: [
        { kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" },
      ],
      recentProjects: [fixture.workspace],
      ...extra,
    }),
  );
}

/**
 * Records every entry created, renamed or removed under the watched checkouts (outside `.git`).
 * The PARK08/PARK09 adverse saw a transient untracked name of 82/83 bytes; this makes such an
 * entry attributable when the app itself is the writer.
 */
export function watchEntries(directories) {
  const events = [];
  const watchers = directories.map((directory) =>
    watch(directory, { recursive: true }, (type, name) => {
      if (!name) return;
      const path = String(name);
      if (path === ".git" || path.startsWith(".git/")) return;
      events.push({
        at: new Date().toISOString(),
        type,
        directory,
        path,
        nameBytes: Buffer.byteLength(path),
      });
    }),
  );
  return {
    events,
    stop: () => watchers.forEach((watcher) => watcher.close()),
  };
}

/**
 * `launchTimeoutMs` bounds the Electron start and the first window (a busy shared machine can take
 * minutes); `appDirectory: true` launches the desktop package folder instead of its built entry.
 */
export function createDesktopSession(fixture, name, report, { launchTimeoutMs = 180_000, appDirectory = false, packagedExecutable, packagedArgs } = {}) {
  const logs = [];
  const session = { app: null, page: null, pid: null, logs };
  session.kill = () => {
    if (!session.pid) return;
    try {
      process.kill(-session.pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
    session.pid = null;
  };
  /** `waitFor`: what marks the window ready (default the composer; a read-only workspace has none). */
  session.launch = async ({ waitFor = "v4-composer-input" } = {}) => {
    session.app = await _electron.launch({
      ...(packagedExecutable ? { ...(await packagedLaunch(packagedExecutable)), args: packagedArgs } : {
        executablePath: require("electron"),
        // `appDirectory: true` launches the desktop package folder (its package.json names the same
        // entry), so app.getAppPath() resolves resources/ and native/ as in a development run.
        args: ["--use-mock-keychain", "--disable-gpu", appDirectory ? join(root, "packages/desktop") : join(root, "packages/desktop/out/main/index.js")],
      }),
      env: {
        ...fixture.env,
        ORVLET_DESKTOP_HOME_DIR: fixture.home,
        ORVLET_DESKTOP_USER_DATA_DIR: join(fixture.home, "electron-profile"),
        ORVLET_DESKTOP_SESSION_DATA_DIR: join(fixture.home, "electron-session"),
        ORVLET_DESKTOP_APPLICATION_NAME: `${name} ${process.pid}`,
        ORVLET_HOME: join(fixture.home, ".orvlet"),
        ORVLET_LOCAL_RUNTIME_DETECTION: "off",
        LANG: "en_US.UTF-8",
        LC_ALL: "en_US.UTF-8",
      },
      timeout: launchTimeoutMs,
    });
    session.pid = session.app.process().pid;
    session.app.process().stdout.on("data", (data) => logs.push(String(data)));
    session.app.process().stderr.on("data", (data) => logs.push(String(data)));
    session.page = await session.app.firstWindow();
    session.page.setDefaultTimeout(30_000);
    session.page.on("pageerror", (error) => report.errors.push(`pageerror: ${error.message}`));
    session.page.on("console", (message) =>
      logs.push(`renderer:${message.type()}: ${message.text()}\n`),
    );
    await session.page.getByTestId(waitFor).first().waitFor({ timeout: launchTimeoutMs });
    return session.page;
  };
  session.close = async () => {
    const app = session.app;
    session.app = null;
    if (app) {
      const child = app.process();
      await app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
      const end = Date.now() + 20_000;
      while (Date.now() < end && child.exitCode === null && child.signalCode === null) await delay(150);
    }
    session.kill();
  };
  return session;
}

export async function confirmDialog(page, testId, label) {
  const modal = page.getByTestId(testId);
  const button = modal.getByTestId("confirm-dialog-confirm");
  await button.waitFor();
  if (label) assert.ok((await button.innerText()).includes(label), `confirm label ${label}`);
  await button.click();
  await modal.waitFor({ state: "hidden" });
}

export function relativeEvents(events, base) {
  return events.map((event) => ({ ...event, directory: relative(base, event.directory) || "." }));
}

/** Review side-pane tab (Add tab > Review), then its Worktrees section. */
export async function openReviewWorktrees(page) {
  const section = page.getByTestId("git-worktrees-section");
  const expandPane = page.getByRole("button", { name: "Expand side pane", exact: true });
  if ((await section.count()) && !(await expandPane.count()) && (await section.first().isVisible())) return section.first();
  if (await expandPane.count()) await expandPane.first().click();
  if (await section.count()) {
    await section.first().waitFor();
    return section.first();
  }
  if (!(await page.getByTestId("git-pane-section-worktrees").count())) {
    const expand = page.getByRole("button", { name: "Expand side pane", exact: true });
    if (await expand.count()) await expand.first().click();
    const addTab = page.getByRole("button", { name: "Add tab", exact: true });
    // The side-pane launcher calls the Review tab "Changes" in newer builds.
    const launcher = page.getByRole("button", { name: /^(Review|Changes)$/u });
    await until(async () => (await addTab.count()) || (await launcher.count()), "side pane", 30_000);
    const review = page.getByRole("tab", { name: /^(Review|Changes)/u });
    if (await review.count()) await review.first().click();
    else if (await launcher.count()) await launcher.first().click();
    else {
      await page.getByRole("button", { name: "Add tab", exact: true }).first().click();
      await page.getByRole("menuitem", { name: /^(Review|Changes)$/u }).click();
    }
  }
  await page.getByTestId("git-pane-section-worktrees").first().click();
  await section.first().waitFor();
  return section.first();
}

export async function until(read, label, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = await read();
    if (last) return last;
    await delay(200);
  }
  throw new Error(`Timed out waiting for ${label}`);
}
