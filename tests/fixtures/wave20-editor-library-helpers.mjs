import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { resolveReleaseIdentity } from "../../scripts/release-version.mjs";

const execFileAsync = promisify(execFile);

/** Terminal sources the terminal Clips fixture guards in addition to the shared paths. */
export const WAVE20_TERMINAL_SOURCE_PATHS = [
  "packages/ui/src/Terminal.tsx",
  "packages/ui/src/WorkspaceTerminalToggleButton.tsx",
  "packages/ui/src/terminal/TerminalPanelToolbar.tsx",
  "packages/ui/src/terminal/TerminalPanelDialogs.tsx",
  "packages/ui/src/terminal/terminalInstanceRegistry.ts",
  "packages/services/src/terminal/terminalService.ts",
  "packages/services/src/terminal/terminalProfile.ts",
  "packages/desktop/src/host/terminalHostLauncher.ts",
  "packages/desktop/src/host/terminalHostEntry.ts",
];

/** Snapshot format of an uncommitted working-tree candidate (see assertWave20GuardedSources). */
export const WAVE20_CANDIDATE_SOURCES_SCHEMA = "orvlet-wave20-candidate-sources/1";

export const WAVE20_SOURCE_GUARD_PATHS = [
  "packages/shared/src/orvlet-engine.ts",
  "packages/desktop/src/main/index.ts",
  "packages/desktop/src/main/orvletEngine.ts",
  "packages/desktop/src/main/orvletEngineRequests.ts",
  "packages/desktop/src/host/orvletEngineMainBridge.ts",
  "packages/desktop/native/orvlet-engine/Sources/OrvletEngine/EngineMain.swift",
  "packages/desktop/native/orvlet-engine/Sources/OrvletEngine/EngineHub.swift",
  "packages/desktop/native/orvlet-engine/Sources/OrvletEngine/HubClient.swift",
  "packages/desktop/native/orvlet-engine/Sources/OrvletEngine/HubCatalog.swift",
  "packages/services/src/model-provider/orvletEnginePort.ts",
  "packages/services/src/model-provider/orvletEngineSettingsOperations.ts",
  "packages/ui/src/settings/model-library/BrowseTab.tsx",
  "packages/ui/src/settings/model-library/ModelLibrarySection.tsx",
  "packages/ui/src/settings/model-library/ModelDetailsDialog.tsx",
  "packages/ui/src/settings/model-library/ModelRecommendationChips-v153-row-592.tsx",
  "packages/ui/src/settings/model-library/modelRecommendations-v153-row-592.ts",
  "packages/ui/src/settings/model-library/modelLibraryShared.ts",
  "packages/ui/src/settings/model-library/ModelEstimateRow.tsx",
  "packages/ui/src/settings/model-library/EstimateContextSelect.tsx",
  "packages/shared/src/local-model-fit.ts",
  "packages/desktop/native/orvlet-engine/Sources/OrvletEngine/ModelFit.swift",
  "packages/ui/test/modelRecommendations-v153-row-592.test.tsx",
  "specs/model-library-multi-hub.md",
  "packages/ui/src/SettingsPage.tsx",
  "packages/ui/src/settings/settingsPageConfig.ts",
  "packages/ui/src/WorkspaceSidebar.tsx",
  "packages/ui/src/PreviewPane.tsx",
  "packages/ui/src/hooks/useWorkspaceServices.tsx",
  "packages/ui/src/workspace-file-tree/WorkspaceFileTree.tsx",
  "packages/ui/src/file-editor/FileEditor.tsx",
  "packages/ui/src/file-editor/EditorClipsAction.tsx",
  "packages/ui/src/file-editor/CodeEditorView.tsx",
  "packages/ui/src/terminal/TerminalClipsDialog.tsx",
  "packages/ui/src/terminal/useTerminalWorkbench.ts",
  "packages/services/src/terminal/workbench/terminalWorkbenchService.ts",
  "packages/services/src/clips/contextualClipsService.ts",
  "packages/desktop/src/host/index.ts",
  "packages/shared/src/contextualClips.ts",
  "packages/shared/src/terminalWorkbenchProtocol.ts",
];

export const WAVE20_BUILD_ASSET_PATHS = [
  "out/metadata/build-meta.json",
  "out/main/index.js",
  "out/renderer/index.html",
  "resources/orvlet-engine/orvlet-engine",
];

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

export async function waitForWave20EditorFocus(page) {
  await waitFor(
    () =>
      page.evaluate(() => {
        const content = document.querySelector("[data-testid='file-editor-content']");
        return Boolean(
          content &&
          (content === document.activeElement || content.contains(document.activeElement)),
        );
      }),
    "editor focus restored after modal teardown",
  );
}

export async function prepareWave20Home(modelPort, fileName, fileContent) {
  const fixture = await createAcpHome(modelPort);
  const filePath = join(fixture.workspace, fileName);
  await writeFile(filePath, fileContent);
  const settingsPath = join(fixture.home, ".orvlet/v2/setting.json");
  await mkdir(dirname(settingsPath), { recursive: true });
  await writeFile(
    settingsPath,
    JSON.stringify({
      chromiumHardwareAcceleration: false,
      computerUseEnabled: false,
      // No microphone, speech, screen or Chrome surface may start in an acceptance profile.
      browserUseChromeEnabled: false,
      companionPetEnabled: false,
      voiceWakeWordEnabled: false,
      voiceConversationApprovals: false,
      voiceModeGlobalShortcutEnabled: false,
      globalDictationShortcutEnabled: false,
      voiceScreenContextEnabled: false,
      settingsSyncFirstRunPromptHandled: true,
      lastWorkspaceSession: [
        { kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" },
      ],
      recentProjects: [fixture.workspace],
    }),
  );
  return { ...fixture, fileName, filePath, fileContent };
}

/**
 * Verifies the built app's commit ancestry and hashes the exact live source and app assets used by
 * this fixture. The Orvlet Engine is required because Model Library search is a native service path.
 */
export async function verifyWave20Build({ sourceRoot, desktopPath }) {
  const metadataPath = join(desktopPath, "out/metadata/build-meta.json");
  const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
  assert.match(metadata.buildCommitId ?? "", /^[0-9a-f]{7,40}$/u, "build commit is recorded");
  const git = async (args) => (await execFileAsync("git", args, { cwd: sourceRoot })).stdout.trim();
  const head = await git(["rev-parse", "HEAD"]);
  const builtCommit = await git(["rev-parse", "--verify", `${metadata.buildCommitId}^{commit}`]);
  await execFileAsync("git", ["merge-base", "--is-ancestor", builtCommit, head], {
    cwd: sourceRoot,
  });

  const candidate = await assertWave20GuardedSources({
    sourceRoot,
    builtCommit,
    buildTime: metadata.buildTime,
    paths: WAVE20_SOURCE_GUARD_PATHS,
    label: "Built app source",
  });

  const sourceHashes = {};
  for (const path of WAVE20_SOURCE_GUARD_PATHS) {
    sourceHashes[path] = sha256(await readFile(join(sourceRoot, path)));
  }
  const buildAssetHashes = {};
  for (const path of WAVE20_BUILD_ASSET_PATHS) {
    const bytes = await readFile(join(desktopPath, path));
    buildAssetHashes[path] = sha256(bytes);
  }
  // The build records the release identity (orvletReleaseVersion when declared), not the bare
  // package version; resolve it the same way the build does.
  const rootManifest = JSON.parse(await readFile(join(sourceRoot, "package.json"), "utf8"));
  assert.equal(metadata.appVersion, resolveReleaseIdentity(rootManifest).appVersion);
  return {
    buildCommitId: metadata.buildCommitId,
    buildCommit: builtCommit,
    checkoutHead: head,
    appVersion: metadata.appVersion,
    buildTime: metadata.buildTime,
    candidate,
    sourceGuardPaths: WAVE20_SOURCE_GUARD_PATHS,
    sourceHashes,
    buildAssetHashes,
  };
}

const gitOutput = async (sourceRoot, args) =>
  (await execFileAsync("git", args, { cwd: sourceRoot, maxBuffer: 256 * 1024 * 1024 })).stdout;

/**
 * Records the exact bytes of an uncommitted working-tree candidate. `capture` runs before any
 * build step; `confirm` runs after the desktop build and proves the guarded bytes did not change
 * while the candidate was built. Nothing here builds, commits or changes the checkout.
 */
export async function captureWave20CandidateSources({ sourceRoot, paths }) {
  const unique = [...new Set(paths)].sort();
  const sourceHashes = {};
  for (const path of unique) sourceHashes[path] = sha256(await readFile(join(sourceRoot, path)));
  const baseCommit = (await gitOutput(sourceRoot, ["rev-parse", "HEAD"])).trim();
  const uncommittedPaths = (await gitOutput(sourceRoot, ["diff", "--name-only", baseCommit, "--", ...unique]))
    .trim()
    .split("\n")
    .filter(Boolean);
  return {
    schema: WAVE20_CANDIDATE_SOURCES_SCHEMA,
    baseCommit,
    capturedAt: new Date().toISOString(),
    sourceHashes,
    uncommittedPaths,
    // Informational: the whole working-tree difference from the base commit at capture time.
    worktreeDiffSha256: sha256(await gitOutput(sourceRoot, ["diff", "--binary", baseCommit])),
  };
}

export async function confirmWave20CandidateSources({ sourceRoot, desktopPath, snapshot }) {
  assert.equal(snapshot.schema, WAVE20_CANDIDATE_SOURCES_SCHEMA);
  const metadata = JSON.parse(await readFile(join(desktopPath, "out/metadata/build-meta.json"), "utf8"));
  const builtCommit = (await gitOutput(sourceRoot, ["rev-parse", "--verify", `${metadata.buildCommitId}^{commit}`])).trim();
  assert.equal(builtCommit, snapshot.baseCommit, "the build recorded the snapshot's base commit");
  const confirmedAt = new Date();
  assert.ok(Date.parse(snapshot.capturedAt) < Date.parse(metadata.buildTime), "snapshot was captured before the build");
  assert.ok(Date.parse(metadata.buildTime) <= confirmedAt.getTime(), "confirmation follows the build");
  for (const [path, expected] of Object.entries(snapshot.sourceHashes)) {
    assert.equal(sha256(await readFile(join(sourceRoot, path))), expected, `${path} changed while the candidate was built`);
  }
  return {
    ...snapshot,
    confirmedAt: confirmedAt.toISOString(),
    buildCommitId: metadata.buildCommitId,
    buildTime: metadata.buildTime,
    worktreeDiffSha256AtConfirm: sha256(await gitOutput(sourceRoot, ["diff", "--binary", snapshot.baseCommit])),
  };
}

/**
 * The guarded sources must be the bytes the candidate was built from. A committed candidate is the
 * build commit itself: no guarded path may differ from it. A candidate built from an uncommitted
 * shared working tree must be declared with ORVLET_WAVE20_CANDIDATE_SOURCES (a snapshot captured
 * before the build and confirmed after it, for this build), and every guarded path must still have
 * exactly the snapshot's bytes. Either way the paths are identified, never skipped.
 */
export async function assertWave20GuardedSources({ sourceRoot, builtCommit, buildTime, paths, label }) {
  const snapshotPath = process.env.ORVLET_WAVE20_CANDIDATE_SOURCES?.trim();
  if (!snapshotPath) {
    const changed = (await gitOutput(sourceRoot, ["diff", "--name-only", builtCommit, "--", ...paths])).trim();
    assert.equal(changed, "", `${label} differs on guarded paths: ${changed}`);
    return { kind: "build-commit", builtCommit };
  }
  const snapshot = JSON.parse(await readFile(snapshotPath, "utf8"));
  assert.equal(snapshot.schema, WAVE20_CANDIDATE_SOURCES_SCHEMA);
  assert.equal(snapshot.baseCommit, builtCommit, "candidate snapshot belongs to the build commit");
  assert.ok(snapshot.confirmedAt, "candidate snapshot was confirmed after the build");
  assert.equal(snapshot.buildTime, buildTime, "candidate snapshot was confirmed for this exact build");
  const uncommittedPaths = [];
  for (const path of paths) {
    assert.ok(snapshot.sourceHashes?.[path], `candidate snapshot covers ${path}`);
    assert.equal(
      sha256(await readFile(join(sourceRoot, path))),
      snapshot.sourceHashes[path],
      `${label}: ${path} differs from the bytes the candidate was built from`,
    );
    if (snapshot.uncommittedPaths?.includes(path)) uncommittedPaths.push(path);
  }
  return {
    kind: "uncommitted-working-tree-snapshot",
    snapshotPath,
    snapshotSha256: sha256(await readFile(snapshotPath)),
    baseCommit: snapshot.baseCommit,
    capturedAt: snapshot.capturedAt,
    confirmedAt: snapshot.confirmedAt,
    uncommittedPaths,
  };
}

/**
 * Before any interaction: Electron's own paths are the disposable ones, every process of the
 * launched group passes `--user-data-dir=<disposable profile>`, and none uses the owner's profile.
 */
export async function verifyWave20Isolation(app, fixture) {
  const profile = join(fixture.home, "electron-profile");
  const ownerHome = userInfo().homedir;
  assert.ok(!fixture.home.startsWith(ownerHome + "/"), "disposable home is outside the owner's home");
  const paths = await app.evaluate(({ app: electronApp }) => ({
    userData: electronApp.getPath("userData"),
    sessionData: electronApp.getPath("sessionData"),
    home: electronApp.getPath("home"),
    isPackaged: electronApp.isPackaged,
  }));
  assert.equal(paths.userData, profile);
  assert.equal(paths.sessionData, join(fixture.home, "electron-session"));
  assert.equal(paths.home, fixture.home);
  const electronPid = app.process().pid;
  const { stdout } = await execFileAsync("/bin/ps", ["-axww", "-o", "pid=,pgid=,command="], {
    maxBuffer: 64 * 1024 * 1024,
  });
  const group = stdout
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/u))
    .filter(Boolean)
    .map(([, pid, pgid, command]) => ({ pid: Number(pid), pgid: Number(pgid), command }))
    .filter((entry) => entry.pid === electronPid || entry.pgid === electronPid);
  const userDataArguments = group.flatMap((entry) =>
    [...entry.command.matchAll(/--user-data-dir=(\S+)/gu)].map((match) => match[1]),
  );
  assert.ok(userDataArguments.length > 0, "Electron processes carry --user-data-dir");
  assert.ok(
    userDataArguments.every((value) => value === profile),
    `every --user-data-dir is the disposable profile: ${JSON.stringify([...new Set(userDataArguments)])}`,
  );
  assert.ok(
    group.every((entry) => !entry.command.includes(join(ownerHome, "Library/Application Support"))),
    "no Electron process uses the owner's Application Support profile",
  );
  return {
    electronPid,
    processesInGroup: group.length,
    userDataArguments: [...new Set(userDataArguments)],
    paths,
  };
}

export async function launchWave20Desktop({ fixture, sourceRoot, desktopPath, name, onApp, launchTimeoutMs = 60_000 }) {
  const require = createRequire(join(sourceRoot, "packages/desktop/package.json"));
  const { _electron } = require("playwright-core");
  const profile = join(fixture.home, "electron-profile");
  const env = {
    ...fixture.env,
    ORVLET_DESKTOP_HOME_DIR: fixture.home,
    ORVLET_DESKTOP_USER_DATA_DIR: profile,
    ORVLET_DESKTOP_SESSION_DATA_DIR: join(fixture.home, "electron-session"),
    ORVLET_DESKTOP_APPLICATION_NAME: `${name} ${process.pid}`,
    ORVLET_HOME: join(fixture.home, ".orvlet"),
    ORVLET_LOCAL_RUNTIME_DETECTION: "off",
    // Movie export cancellation (row 1570) swaps in a wrapper at this path; while the file does not exist the movie
    // service falls through to the ffmpeg on PATH.
    ORVLET_FFMPEG: join(fixture.home, "movie-tools", "ffmpeg"),
    // Parallel fixture apps on one machine must not compete for the fixed development debugging port.
    ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1",
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
  };
  for (const variable of [
    "HOME",
    "ORVLET_DESKTOP_USER_DATA_DIR",
    "ORVLET_DESKTOP_SESSION_DATA_DIR",
    "ORVLET_HOME",
    "ORVLET_DATA_BASE_DIR",
    "ORVLET_STORAGE_DIR",
    "ORVLET_SESSION_DB_PATH",
    "ORVLET_PERSONAL_PROVIDER_CONFIG_FILE",
  ]) {
    assert.ok(String(env[variable] ?? "").startsWith(fixture.home), `${variable} points into the disposable home`);
  }
  assert.equal(env.SSH_AUTH_SOCK, undefined, "the owner's SSH agent is not passed to the app");
  // ORVLET_PACKAGED_EXECUTABLE runs a built application bundle (as tests/orvlet-packaged-smoke.mjs does)
  // instead of the source tree under the Electron development binary.
  const packaged = process.env.ORVLET_PACKAGED_EXECUTABLE?.trim();
  const app = await _electron.launch({
    executablePath: packaged || require("electron"),
    args: ["--use-mock-keychain", "--disable-gpu", `--user-data-dir=${profile}`, ...(packaged ? [] : [desktopPath])],
    cwd: packaged ? fixture.home : desktopPath,
    env,
    timeout: launchTimeoutMs,
  });
  onApp?.(app); // Register the returned application before caller path/composer waits.
  return app;
}

export async function waitFor(read, label, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${label}`);
}
