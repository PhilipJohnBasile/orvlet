// Real SSH desktop acceptance support. No remote service, editor or connection is substituted.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { computeDeterministicSourceSha256 } from "../../scripts/deterministic-tar-archive.mjs";
import { assertWave20GuardedSources, verifyWave20Build, waitFor } from "./wave20-editor-library-helpers.mjs";

const exec = promisify(execFile);
export const sha256 = (value) => createHash("sha256").update(value).digest("hex");
export const exists = (path) => access(path).then(() => true, () => false);
export const REMOTE_CLIPS_SOURCE_PATHS = `
specs/contextual-clips-remote-editor-v153-row-1053.md specs/terminal-workbench.md
packages/ui/src/SSHDialog.tsx packages/ui/src/RemoteConnectionFields.tsx
packages/ui/src/RemoteConnectionDialogContent.tsx packages/ui/src/DirectoryBrowser.tsx
packages/ui/src/WorkspaceSidebarItem.tsx packages/ui/src/root/useRemoteWorkspaceHistory.ts
packages/ui/src/lib/remoteWorkspaceHistoryIdentity.ts packages/ui/src/lib/fileEditor.ts
packages/services/src/file/fileService.ts packages/services/src/file/workspaceTextFileEdit.ts
packages/ui/src/store/remoteWorkspaceSessionStore.ts packages/ui/src/hooks/useWorkspaceServices.tsx
packages/desktop/src/host/windowRemoteConnectionRegistry.ts
packages/desktop/src/host/remoteWorkspaceServiceCollection.ts
packages/desktop/src/main/desktopRuntimeEnv.ts packages/server/src/remote/connect.ts
packages/server/src/remote/deploy.ts packages/server/src/remote/ssh-backend.ts
packages/server/src/remote/remoteAssetInstaller.ts packages/server/src/remote/remoteAssetLiveIdentity.ts
packages/server/src/remote/remoteAssetManifest.ts packages/server/src/remote/sshConnection.ts
packages/server/src/remote/sshHostKeyVerification.ts packages/server/src/entry-stdio.ts
packages/server/build-remote.ts packages/server/buildRemoteValidation.ts
scripts/prepare-prebuilds.mjs scripts/deterministic-tar-archive.mjs
packages/shared/src/runtime-tool-runtime.ts packages/shared/src/contextualClips.ts
packages/services/src/terminal/workbench/terminalWorkbenchService.ts
`.trim().split(/\s+/u);

/**
 * TypeScript's incremental type-check caches (`*.tsbuildinfo`) may sit in `out/` and are rewritten
 * by any type check of the checkout; the app never loads them, so they are not candidate bytes.
 */
export const isTypeCheckCache = (key) => key.endsWith(".tsbuildinfo");

export async function treeHashes(directory, { ignore = () => false } = {}) {
  const files = {};
  async function visit(current) {
    for (const entry of (await readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(current, entry.name);
      const key = relative(directory, path);
      if (ignore(key)) continue;
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) files[key] = sha256(await readFile(path));
      else if (entry.isSymbolicLink()) files[key] = { link: await readlink(path), target: await realpath(path) };
      else throw new Error(`Unsupported artifact entry: ${path}`);
    }
  }
  await visit(directory);
  return { fileCount: Object.keys(files).length, sha256: sha256(JSON.stringify(files)), files };
}

/** A release must be supplied by the build owner; the fixture never prepares or downloads one. */
export async function captureRemoteClipsIdentity({ sourceRoot, desktopPath }) {
  const build = await verifyWave20Build({ sourceRoot, desktopPath });
  build.remoteCandidate = await assertWave20GuardedSources({
    sourceRoot, builtCommit: build.buildCommit, buildTime: build.buildTime, paths: REMOTE_CLIPS_SOURCE_PATHS, label: "Remote/clip source",
  });
  for (const path of REMOTE_CLIPS_SOURCE_PATHS) build.sourceHashes[path] = sha256(await readFile(join(sourceRoot, path)));
  const fixtureHashes = {};
  for (const path of ["tests/fixtures/wave20-remote-clips-acceptance.mjs", "tests/fixtures/wave20-remote-clips-helpers.mjs", "tests/fixtures/wave20-editor-library-helpers.mjs", "apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts"]) {
    fixtureHashes[path] = sha256(await readFile(join(sourceRoot, path)));
  }
  const releaseDir = join(desktopPath, "remote-assets/releases", build.appVersion);
  const manifest = JSON.parse(await readFile(join(releaseDir, "manifest-darwin-arm64.json"), "utf8"));
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.appVersion, build.appVersion);
  assert.equal(manifest.platformArch, "darwin-arm64");
  const required = ["server-bundle", "node-runtime", "node-pty", "orvlet", "ripgrep"];
  assert.equal(new Set(manifest.components.map((entry) => entry.id)).size, manifest.components.length);
  for (const id of required) assert.ok(manifest.components.some((entry) => entry.id === id), `release has ${id}`);
  const components = {};
  for (const component of manifest.components) {
    assert.match(component.sha256, /^[0-9a-f]{64}$/u);
    const archive = resolve(desktopPath, "remote-assets", component.artifactPath);
    const mount = resolve(releaseDir, component.mount);
    assert.ok(archive.startsWith(join(desktopPath, "remote-assets/components") + "/"));
    assert.ok(mount.startsWith(releaseDir + "/"));
    assert.equal(sha256(await readFile(archive)), component.sha256, `${component.id} archive digest`);
    assert.equal(computeDeterministicSourceSha256(mount), component.sourceSha256, `${component.id} extracted source digest`);
    components[component.id] = { ...component, archive };
  }
  const requiredFiles = ["server/orvlet-server.cjs", "node/darwin-arm64/node", "node-pty/darwin-arm64/pty.node", "node-pty/darwin-arm64/spawn-helper", "orvlet/darwin-arm64/orvlet.cjs", "tools/darwin-arm64/ripgrep/rg"];
  for (const path of requiredFiles) assert.equal((await stat(join(releaseDir, path))).isFile(), true, path);
  const candidateServer = join(desktopPath, "../server/dist/remote/orvlet-server.cjs");
  assert.equal(sha256(await readFile(join(releaseDir, "server/orvlet-server.cjs"))), sha256(await readFile(candidateServer)), "release server matches this candidate's remote build output");
  const artifacts = {};
  for (const path of ["out", "resources/orvlet-engine", "bundled-agents"]) artifacts[path] = await treeHashes(join(desktopPath, path), { ignore: isTypeCheckCache });
  artifacts.remoteRelease = await treeHashes(releaseDir);
  artifacts.remoteComponentArchives = Object.fromEntries(Object.values(components).map((entry) => [entry.artifactPath, entry.sha256]));
  const require = createRequire(join(sourceRoot, "packages/desktop/package.json"));
  const electron = require("electron");
  artifacts.electron = { path: electron, sha256: sha256(await readFile(electron)) };
  // An unpackaged desktop's Host runs as a development runtime, which deploys the agent from this
  // local development bundle (specs/standalone-desktop.md); it must be the release's agent bytes.
  const developmentAgentBundle = join(sourceRoot, "apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
  artifacts.developmentAgentBundle = { path: developmentAgentBundle, sha256: sha256(await readFile(developmentAgentBundle)) };
  assert.equal(artifacts.developmentAgentBundle.sha256, sha256(await readFile(join(releaseDir, "orvlet/darwin-arm64/orvlet.cjs"))), "development agent bundle is the release's agent");
  return { ...build, fixtureHashes, artifacts, remoteRelease: { releaseDir, candidateServer, manifest, components } };
}

export async function startRemoteClipsSshd({ output, fileName, originalText }) {
  assert.equal(process.platform, "darwin");
  assert.equal(process.arch, "arm64");
  await access("/usr/sbin/sshd");
  await access("/usr/libexec/sftp-server");
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row1053-sshd-")));
  const home = join(dir, "remote-home");
  const workspace = join(home, "remote-clip-project");
  await mkdir(workspace, { recursive: true });
  await mkdir(join(workspace, "row1053-directory-proof"));
  const filePath = join(workspace, fileName);
  await writeFile(filePath, originalText);
  await exec("git", ["init", "-q", "-b", "main"], { cwd: workspace });
  const hostKey = join(dir, "host_ed25519");
  const clientKey = join(dir, "client_ed25519");
  for (const path of [hostKey, clientKey]) await exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path]);
  const authorized = join(dir, "authorized_keys");
  await writeFile(authorized, await readFile(clientKey + ".pub"), { mode: 0o600 });
  await chmod(clientKey, 0o600);
  const port = await new Promise((done, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { const port = server.address().port; server.close(() => done(port)); });
  });
  const config = join(dir, "sshd_config");
  await writeFile(config, [
    `Port ${port}`, "ListenAddress 127.0.0.1", `HostKey ${hostKey}`, `PidFile ${dir}/sshd.pid`,
    `AuthorizedKeysFile ${authorized}`, "PubkeyAuthentication yes", "PasswordAuthentication no",
    "KbdInteractiveAuthentication no", "UsePAM no", "StrictModes no", "LogLevel VERBOSE",
    "Subsystem sftp /usr/libexec/sftp-server",
    `SetEnv HOME=${home} ZDOTDIR=${home} HISTFILE=${home}/.shell_history ORVLET_DATA_BASE_DIR=${home} ORVLET_STORAGE_DIR=${home}/.orvlet`,
    "",
  ].join("\n"));
  const fingerprint = (await exec("ssh-keygen", ["-l", "-E", "sha256", "-f", hostKey + ".pub"])).stdout.trim().split(/\s+/u)[1];
  let stderr = "";
  const child = spawn("/usr/sbin/sshd", ["-D", "-e", "-f", config], { stdio: ["ignore", "ignore", "pipe"], env: { PATH: process.env.PATH }, detached: true });
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  let childError;
  child.once("error", (error) => { childError = error; });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, "owned sshd exit", 10_000).catch(() => child.kill("SIGKILL"));
    for (const process of await ownedRemoteProcesses(home)) {
      try { globalThis.process.kill(process.pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
    await waitFor(async () => (await ownedRemoteProcesses(home)).length === 0, "owned remote processes exit", 10_000);
    await writeFile(join(output, "sshd.log"), stderr);
  };
  try {
    await waitFor(() => {
      if (childError) throw childError;
      if (child.exitCode !== null) throw new Error(`sshd exited: ${stderr}`);
      return stderr.includes("Server listening");
    }, "owned loopback OpenSSH listening", 10_000);
  } catch (error) { await stop(); throw error; }
  return { dir, home, workspace, filePath, clientKey, port, fingerprint, username: userInfo().username,
    log: () => stderr, stop, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

export async function connectRemoteClipsUi(page, sshd, output) {
  await page.getByTestId("project-add").click();
  await page.getByRole("menuitem", { name: "Remote connection", exact: true }).click();
  const dialog = page.getByTestId("ssh-dialog");
  await dialog.waitFor();
  await dialog.getByTestId("remote-kind-ssh").click();
  await dialog.getByRole("button", { name: "Next", exact: true }).click();
  await dialog.getByTestId("ssh-host-input").fill("127.0.0.1");
  await dialog.getByTestId("ssh-port-input").fill(String(sshd.port));
  await dialog.getByTestId("ssh-username-input").fill(sshd.username);
  await dialog.getByTestId("ssh-auth-private-key").click();
  await dialog.getByTestId("ssh-private-key-input").fill(sshd.clientKey);
  await dialog.getByRole("button", { name: "Start connection", exact: true }).click();
  const trust = page.getByTestId("ssh-host-key-confirm");
  // Confirm buttons carry their keyboard hint in the accessible name ("Trust and connect ⏎").
  const trustButton = trust.getByTestId("confirm-dialog-confirm");
  await trustButton.waitFor({ timeout: 45_000 });
  assert.match(await trustButton.innerText(), /^Trust and connect/u);
  assert.ok((await trust.innerText()).includes(sshd.fingerprint), "real UI host-key prompt matches this sshd key");
  await page.screenshot({ path: join(output, "remote-ssh-host-trust.png"), fullPage: true });
  await trustButton.click();
  const path = dialog.getByPlaceholder("Enter path", { exact: true });
  await path.waitFor({ timeout: 120_000 });
  await path.fill(sshd.workspace);
  await dialog.getByRole("button", { name: "Go", exact: true }).click();
  await dialog.getByRole("button", { name: /^row1053-directory-proof/u }).waitFor();
  assert.equal(await path.inputValue(), sshd.workspace);
  await dialog.getByRole("button", { name: /^Select this directory/u }).click();
  await dialog.waitFor({ state: "hidden", timeout: 60_000 });
  // A newly opened project asks whether to trust it. This disposable project is the fixture's own,
  // so the fixture answers the real prompt the way its owner would; the answer is recorded.
  const trustPrompt = page.getByTestId("folder-trust-prompt");
  if (await trustPrompt.waitFor({ timeout: 20_000 }).then(() => true, () => false)) {
    const prompt = (await trustPrompt.innerText()).split("\n")[0];
    await page.getByTestId("folder-trust-accept").click();
    await trustPrompt.waitFor({ state: "hidden", timeout: 20_000 });
    return { folderTrustPrompt: prompt, folderTrustAccepted: true };
  }
  return { folderTrustPrompt: null, folderTrustAccepted: false };
}

/** Read-only observation of the mounted FileEditor props; never invokes or substitutes a service. */
export async function editorRouteHandle(page) {
  const route = await page.evaluateHandle(() => {
    const element = document.querySelector('[data-testid="file-editor"]');
    const key = element && Object.keys(element).find((name) => name.startsWith("__reactFiber$"));
    for (let fiber = key && element[key]; fiber; fiber = fiber.return) {
      const props = fiber.memoizedProps;
      if (props?.fileService && props?.workspaceRoot && props?.path && props?.draftKey) return props;
    }
    return null;
  });
  const info = await route.evaluate((props) => props && ({ workspaceRoot: props.workspaceRoot, workspaceIdentity: props.workspaceIdentity ?? null, remoteSessionId: props.remoteSessionId ?? null, path: props.path, draftKey: props.draftKey }));
  assert.ok(info, "mounted production FileEditor exposes its actual routing props");
  return { route, info };
}

export async function assertRemoteDeployment(sshd, identity) {
  const deployed = join(sshd.home, ".orvlet/server");
  const files = { "orvlet-server.cjs": "server/orvlet-server.cjs", node: "node/darwin-arm64/node", "build/Release/pty.node": "node-pty/darwin-arm64/pty.node", "build/Release/spawn-helper": "node-pty/darwin-arm64/spawn-helper", "tools/ripgrep/rg": "tools/darwin-arm64/ripgrep/rg", "agents/orvlet/orvlet.cjs": "orvlet/darwin-arm64/orvlet.cjs" };
  const hashes = {};
  for (const [remote, local] of Object.entries(files)) {
    hashes[remote] = sha256(await readFile(join(deployed, remote)));
    assert.equal(hashes[remote], sha256(await readFile(join(identity.remoteRelease.releaseDir, local))), `actual uploaded ${remote}`);
  }
  const componentMarkers = {};
  for (const id of ["server-bundle", "node-runtime", "node-pty"]) {
    const marker = JSON.parse(await readFile(join(deployed, ".asset-components", id + ".json"), "utf8"));
    assert.equal(marker.id, id);
    assert.equal(marker.platformArch, "darwin-arm64");
    if (id === "server-bundle") assert.equal(marker.sha256, identity.remoteRelease.components[id].sha256);
    else assert.equal(marker.version, identity.remoteRelease.components[id].version.replace(/\+[0-9a-f]{12,64}$/u, ""));
    componentMarkers[id] = marker;
  }
  // The source app's development Host delivers the agent through the development path: the local
  // development bundle (asserted above to be the release's agent bytes) plus a `.dev-version`
  // content marker, instead of the packaged component marker.
  const agentDir = join(deployed, "agents/orvlet");
  assert.equal(hashes["agents/orvlet/orvlet.cjs"], identity.artifacts.developmentAgentBundle.sha256, "uploaded agent is the local development bundle");
  const developmentAgentVersion = (await readFile(join(agentDir, ".dev-version"), "utf8")).trim();
  assert.match(developmentAgentVersion, /^[0-9a-f]{64}$/u, "development agent content marker");
  assert.equal(await exists(join(deployed, ".asset-components/orvlet.json")), false, "no packaged agent marker on the development path");
  componentMarkers.orvlet = { deliveredBy: "development-runtime", devVersion: developmentAgentVersion, runtimeVersion: (await readFile(join(agentDir, ".version"), "utf8")).trim() };
  assert.match(sshd.log(), /Accepted publickey/u, "independent sshd observed real key authentication");
  assert.match(sshd.log(), /subsystem 'sftp'/u, "independent sshd observed real SFTP upload");
  const processes = await ownedRemoteProcesses(sshd.home);
  assert.ok(processes.some((process) => process.command.includes(`${deployed}/orvlet-server.cjs`)), "deployed remote server is a real running process");
  return { directory: deployed, hashes, componentMarkers, processes, publicKeyAuthentication: true, sftpUpload: true };
}

export async function ownedRemoteProcesses(home) {
  const output = (await exec("ps", ["-axo", "pid=,command="])).stdout;
  return output.split("\n").flatMap((line) => {
    const match = line.trim().match(/^(\d+)\s+(.*)$/u);
    return match && match[2].includes(`${home}/.orvlet/server/`) ? [{ pid: Number(match[1]), command: match[2] }] : [];
  });
}

export async function readPersistedRemoteIdentity(home, sshd) {
  return waitFor(async () => {
    const settings = JSON.parse(await readFile(join(home, ".orvlet/v2/setting.json"), "utf8"));
    const entry = settings.lastWorkspaceSession?.find((value) => value.kind === "remote" && value.workspacePath === sshd.workspace);
    if (!entry) return false;
    assert.equal(entry.target.kind, "ssh");
    assert.equal(entry.target.host, "127.0.0.1");
    assert.equal(entry.target.port, sshd.port);
    assert.equal(entry.target.username, sshd.username);
    const expected = `remote:ssh:127.0.0.1:${sshd.port}:${sshd.username}:${sshd.workspace}`;
    assert.equal(entry.workspaceIdentity, expected);
    return { workspacePath: entry.workspacePath, workspaceIdentity: entry.workspaceIdentity, target: { kind: "ssh", host: entry.target.host, port: entry.target.port, username: entry.target.username } };
  }, "remote workspace identity persisted by the app");
}
