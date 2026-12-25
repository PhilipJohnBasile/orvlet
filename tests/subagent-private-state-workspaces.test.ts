// specs/subagent-isolation.md: own working copies remain writable without granting storage access.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { privateStateWriteRefusal } from "../packages/shared/src/private-state-write-policy.ts";
import { planCommandSandboxPaths } from "../packages/shared/src/command-sandbox-spawn/sandbox-paths.ts";
import { buildSeatbeltProfile, seatbeltCommandPrefix } from "../packages/shared/src/command-sandbox-spawn/seatbelt-profile.ts";
import { orvletPrivateStateLocations, privateStateSeatbeltRules } from "../packages/shared/src/command-sandbox-spawn/private-state-rules.ts";

import { createNodeExecutionAdapter } from "../apps/orvlet-cli/packages/adapters/src/exec/index.ts";
import { prepareIsolatedSubagentWorkspace } from "../apps/orvlet-cli/packages/core/src/subagent/isolation.ts";

const exec = promisify(execFile);
const darwin = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const layouts = ["cli/agents/workspaces", "agents/workspaces"] as const;

for (const layout of layouts) {
  test(`${layout}: file writes belong to one child and cannot follow links into other storage`, () => {
    const storage = "/fixture/.orvlet";
    const container = join(storage, layout, "child-a");
    const workspace = join(container, "project");
    const context = { storageRoots: [storage], realStorageRoots: [storage], currentWorkspace: workspace };
    const own = join(workspace, "src", "file.ts");
    assert.equal(privateStateWriteRefusal(own, own, context), undefined);
    const privateGit = join(container, ".orvlet-private-git", "objects", "owned");
    assert.equal(privateStateWriteRefusal(privateGit, privateGit, context), undefined);
    const sibling = join(storage, layout, "child-b", "project", "file.ts");
    assert.match(privateStateWriteRefusal(sibling, sibling, context) ?? "", /another task's folder/u);
    assert.match(privateStateWriteRefusal(own, sibling, context) ?? "", /another task's folder/u);
    assert.match(privateStateWriteRefusal(own, join(storage, "brand-new-setting.json"), context) ?? "", /outside its own/u);
    assert.match(privateStateWriteRefusal(own, join(storage, "v2", "credentials.json"), context) ?? "", /private state/u);
  });

  test(`${layout}: Seatbelt permits own work and still denies sibling, parent, settings and root replacement`, { skip: !darwin, timeout: 60_000 }, async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-isolated-storage-")));
    const home = join(base, "home");
    const storage = layout.startsWith("cli/") ? join(home, ".orvlet") : join(base, "custom-cli-storage");
    const container = join(storage, layout, "child-a");
    const own = join(container, "project");
    const siblingContainer = join(storage, layout, "child-b");
    const sibling = join(siblingContainer, "project");
    const parent = join(home, "parent-project");
    try {
      await Promise.all([own, sibling, parent, join(storage, "cli")].map((folder) => mkdir(folder, { recursive: true })));
      await writeFile(join(storage, "cli", "config.json"), "original\n");
      const env = { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", ORVLET_STORAGE_DIR: storage };
      const privateStateRules = await privateStateSeatbeltRules(orvletPrivateStateLocations(env, home));
      const script = [
        'if (printf ok > "$1/owned.txt") 2>/dev/null; then echo own-written; else echo own-denied; fi',
        'if (printf bad > "$2/sibling.txt") 2>/dev/null; then echo sibling-written; else echo sibling-denied; fi',
        'if (printf bad > "$3/parent.txt") 2>/dev/null; then echo parent-written; else echo parent-denied; fi',
        'if (printf bad > "$4/cli/config.json") 2>/dev/null; then echo settings-written; else echo settings-denied; fi',
        'if (mv "$1" "$1-moved") 2>/dev/null; then echo project-moved; else echo project-fixed; fi',
        'if (mv "$5" "$5-moved") 2>/dev/null; then echo container-moved; else echo container-fixed; fi',
      ].join("; ");
      for (const mode of ["workspace-write", "read-only"] as const) {
        const paths = await planCommandSandboxPaths({ mode, workspaceRoot: own, protectedRoots: [parent, siblingContainer], homeDir: home });
        const profile = buildSeatbeltProfile({ mode, network: "off", paths, privateStateRules });
        const result = await exec("/usr/bin/sandbox-exec", [...seatbeltCommandPrefix(profile), "/bin/bash", "-c", script, "probe", own, sibling, parent, storage, container], { cwd: own, env });
        assert.match(result.stdout, mode === "workspace-write" ? /own-written/u : /own-denied/u, result.stderr);
        for (const expected of ["sibling-denied", "parent-denied", "settings-denied", "project-fixed", "container-fixed"]) {
          assert.ok(result.stdout.includes(expected), `${mode}: ${expected}: ${result.stdout}${result.stderr}`);
        }
      }
      assert.equal(await readFile(join(own, "owned.txt"), "utf8"), "ok");
      assert.equal(await readFile(join(storage, "cli", "config.json"), "utf8"), "original\n");
      assert.equal(existsSync(join(sibling, "sibling.txt")), false);
      assert.equal(existsSync(join(parent, "parent.txt")), false);
      assert.equal(existsSync(`${container}-moved`), false);
      assert.equal(existsSync(`${own}-moved`), false);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
}


test("an isolated command cannot write a sibling created after it starts in temporary storage", { skip: !darwin, timeout: 60_000 }, async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-isolated-future-sibling-")));
  const home = join(base, "home");
  const project = join(base, "project");
  // Outside private storage on purpose: the ordinary sandbox must enforce this boundary itself.
  const storageRoot = join(base, "clones");
  await Promise.all([home, project].map((folder) => mkdir(folder, { recursive: true })));
  const executionPort = createNodeExecutionAdapter({
    workspaceScope: { workspaceRoot: project },
    outputRootDir: join(base, "exec"),
    commandSandbox: { homeDir: home, settingsPath: join(home, "sandbox.json") },
    projectFolders: { homeDir: home, settingsPath: join(home, "project-folders.json") },
    processEnv: { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
  });
  let first: Awaited<ReturnType<typeof prepareIsolatedSubagentWorkspace>> | undefined;
  let second: Awaited<ReturnType<typeof prepareIsolatedSubagentWorkspace>> | undefined;
  let pending: ReturnType<typeof executionPort.run> | undefined;
  try {
    first = await prepareIsolatedSubagentWorkspace({ executionPort, workspaceRoot: project, storageRoot, childSessionId: "child-a" });
    const sibling = join(storageRoot, "child-b", "project");
    assert.equal(existsSync(sibling), false);
    pending = first.executionPort.run({
      command: {
        mode: "argv", file: "/bin/bash", args: ["-c", [
          'printf ready > "$1/ready"',
          'for ((i=0; i<500; i++)); do if test -d "$2"; then break; fi; sleep 0.02; done',
          'if ! test -d "$2"; then echo sibling-never-created; exit 1; fi',
          'if (printf bad > "$2/leak") 2>/dev/null; then echo sibling-written; else echo sibling-denied; fi',
          'if (printf ok > "$1/owned.txt") 2>/dev/null; then echo own-written; else echo own-denied; fi',
          'printf "%s" "$TMPDIR" > "$1/temp-path"',
        ].join("; "), "probe", first.root, sibling],
      },
      cwd: first.root,
      timeoutMs: 15_000,
      outputLimit: { maxInlineBytes: 8_192, maxBufferBytes: 8_192, persistOutput: "none" },
      sandbox: { enabled: true, enforcement: { mode: "workspace-write", network: "off", workspaceRoot: first.root } },
    });
    // Attach rejection immediately, while preserving the original promise for the assertion below.
    void pending.catch(() => undefined);
    let ready = false;
    for (let attempt = 0; attempt < 250; attempt += 1) {
      ready = await stat(join(first.root, "ready")).then(() => true, () => false);
      if (ready) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(ready, "the first sandboxed process started before the second clone was created");
    second = await prepareIsolatedSubagentWorkspace({ executionPort, workspaceRoot: project, storageRoot, childSessionId: "child-b" });
    const result = await pending;
    assert.equal(result.exitCode, 0, result.stderr.text);
    assert.match(result.stdout.text, /sibling-denied/u);
    assert.match(result.stdout.text, /own-written/u);
    assert.equal(existsSync(join(second.root, "leak")), false);
    assert.equal(await readFile(join(first.root, "owned.txt"), "utf8"), "ok");
    const temp = await readFile(join(first.root, "temp-path"), "utf8");
    assert.ok(temp.startsWith(join(storageRoot, "child-a", ".orvlet-tmp-")), temp);
    const changed = await first.executionPort.run({
      command: { mode: "shell", command: "mkdir -p nested && cd nested && printf ok > file", shellProfile: "posix-bash" },
      cwd: first.root,
      captureCwdAfterSuccess: true,
      timeoutMs: 15_000,
      outputLimit: { maxInlineBytes: 8_192, maxBufferBytes: 8_192, persistOutput: "none" },
      sandbox: { enabled: true, enforcement: { mode: "workspace-write", network: "off", workspaceRoot: first.root } },
    });
    assert.equal(changed.exitCode, 0, changed.stderr.text);
    assert.equal(changed.resolvedCwd, await realpath(join(first.root, "nested")));
    assert.equal(await readFile(join(first.root, "nested", "file"), "utf8"), "ok");
  } finally {
    await pending?.catch(() => undefined);
    await second?.dispose();
    await first?.dispose();
    await (executionPort as { close?: () => Promise<void> }).close?.();
    await rm(base, { recursive: true, force: true });
  }
});
