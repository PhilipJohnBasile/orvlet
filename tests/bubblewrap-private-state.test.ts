// Linux command sandbox and Orvlet's private state (specs/command-sandbox.md). Runs real bubblewrap
// when it is installed on a Linux host; otherwise only the mount plan is checked.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildBubblewrapArgs } from "../packages/shared/src/command-sandbox-spawn/bubblewrap-args.ts";
import {
  bubblewrapPrivateStateArgs,
  findBubblewrapHostFolders,
  planBubblewrapPrivateStateMounts,
} from "../packages/shared/src/command-sandbox-spawn/bubblewrap-private-state.ts";
import { prepareSandboxedSpawn } from "../packages/shared/src/command-sandbox-spawn/command-sandbox.ts";
import {
  orvletPrivateStateLocations,
  orvletStorageRoots,
} from "../packages/shared/src/command-sandbox-spawn/private-state-rules.ts";
import { HERD_SOCKET_ENV } from "../packages/shared/src/herd-socket.ts";

const bwrap = spawnSync("sh", ["-c", "command -v bwrap"], {
  encoding: "utf8",
}).stdout.trim();
const testTmpDir = realpathSync(tmpdir());
const canRun =
  process.platform === "linux" &&
  Boolean(bwrap) &&
  spawnSync(bwrap, ["--ro-bind", "/", "/", "--", "true"]).status === 0;

function fixture() {
  const home = mkdtempSync(join(testTmpDir, "orvlet-bwrap-private-"));
  const storage = join(home, ".orvlet");
  const task = join(storage, "worktrees", "repo", "task");
  for (const folder of [
    join(storage, "v2"),
    join(storage, "cli", "serve"),
    join(storage, "herd"),
    task,
    join(home, "project"),
  ]) {
    mkdirSync(folder, { recursive: true });
  }
  writeFileSync(join(storage, "v2", "credentials.json"), "SECRET-CREDENTIAL");
  writeFileSync(join(storage, "v2", "credentials.json.tmp-1"), "SECRET-TEMP");
  writeFileSync(join(storage, "cli", "serve", "access.db"), "SECRET-ACCESS");
  writeFileSync(join(storage, "settings.json"), "{}");
  writeFileSync(join(home, ".bashrc"), "# user shell");
  writeFileSync(join(task, "README.md"), "task file");
  return { home, storage, task };
}

function runInSandbox(
  home: string,
  writableRoots: string[],
  script: string,
  hostFolders: string[] = [],
) {
  const locations = orvletPrivateStateLocations({}, home);
  const privateArgs = bubblewrapPrivateStateArgs(
    planBubblewrapPrivateStateMounts({ locations, writableRoots, hostFolders }),
  );
  const base = buildBubblewrapArgs({
    network: "off",
    paths: {
      writableRoots,
      protectedSubpaths: [],
      protectedLiterals: [],
    } as never,
    privateStateArgs: privateArgs,
  });
  const args = [...base, "sh", "-c", script];
  return spawnSync(bwrap, args, {
    encoding: "utf8",
    env: { HOME: home, PATH: process.env.PATH },
  });
}

test("the mount plan hides private files and folders and keeps task worktrees writable", () => {
  const { home, storage, task } = fixture();
  try {
    const plan = planBubblewrapPrivateStateMounts({
      locations: orvletPrivateStateLocations({}, home),
      writableRoots: [task],
    });
    assert.ok(plan.hiddenFolders.includes(join(storage, "cli", "serve")));
    assert.ok(plan.hiddenFiles.includes(join(storage, "v2", "credentials.json")));
    assert.ok(plan.hiddenFiles.includes(join(storage, "v2", "credentials.json.tmp-1")));
    assert.ok(plan.readOnly.includes(storage));
    assert.ok(plan.writable.includes(task));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test(
  "bubblewrap commands cannot read private state or write protected areas",
  { skip: !canRun },
  () => {
    const { home, storage, task } = fixture();
    try {
      const result = runInSandbox(
        home,
        [task, home],
        [
          `cat ${join(storage, "v2", "credentials.json")}; echo "[cred]"`,
          `cat ${join(storage, "v2", "credentials.json.tmp-1")}; echo "[tmp]"`,
          `ls ${join(storage, "cli", "serve")}; echo "[serve]"`,
          `echo changed > ${join(home, ".bashrc")} 2>/dev/null && echo "bashrc-written" || echo "bashrc-denied"`,
          `echo x > ${join(storage, "settings.json")} 2>/dev/null && echo "storage-written" || echo "storage-denied"`,
          `echo ok > ${join(task, "out.txt")} && echo "task-written"`,
          `echo ok > ${join(home, "project", "out.txt")} && echo "project-written"`,
          `mv ${task} ${task}-moved 2>/dev/null && echo "task-moved" || echo "task-fixed"`,
        ].join("; "),
      );
      assert.equal(result.status, 0, result.stderr);
      const out = result.stdout;
      assert.doesNotMatch(out, /SECRET/u);
      assert.match(out, /bashrc-denied/u);
      assert.match(out, /storage-denied/u);
      assert.match(out, /task-written/u);
      assert.match(out, /project-written/u);
      assert.match(out, /task-fixed/u);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

// The host folders the Seatbelt profile denies by name (specs/command-sandbox.md, Linux): the
// terminal host's token and socket start unsandboxed shells, a kept provider host's attach record
// hands out the engine token, and the headless server's short socket answers with its owner token.
function hostFixture() {
  const { home, storage, task } = fixture();
  const temporary = join(home, "tmp");
  const terminalHost = join(temporary, "orvlet-th-501-0123456789ab");
  const providerSocket = join(temporary, "orvlet-provider-0123456789abcdef");
  const serveSocket = join(temporary, "orvlet-serve-501");
  const providerHosts = join(storage, "v2", "run", "provider-hosts");
  for (const folder of [terminalHost, providerSocket, serveSocket, providerHosts]) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
  }
  writeFileSync(join(terminalHost, "token"), "SECRET-TERMINAL-TOKEN");
  writeFileSync(join(providerHosts, "engine.json"), "SECRET-ATTACH-TOKEN");
  // Not host folders: other names, a file with a host name, and a link with a host name.
  mkdirSync(join(temporary, "orvlet-th-notes"));
  mkdirSync(join(temporary, "orvlet-serve-501-extra"));
  writeFileSync(join(temporary, "orvlet-th-2-abc"), "file");
  mkdirSync(join(home, "elsewhere"));
  symlinkSync(join(home, "elsewhere"), join(temporary, "orvlet-th-3-def"));
  return { home, storage, task, temporary, terminalHost, providerSocket, serveSocket, providerHosts };
}

test("host folders in temporary folders and storage roots are found and hidden", async () => {
  const fx = hostFixture();
  try {
    const found = await findBubblewrapHostFolders({
      temporaryFolders: [fx.temporary, "relative/tmp", join(fx.home, "missing")],
      storageRoots: orvletStorageRoots({}, fx.home),
    });
    assert.deepEqual(
      [...found].sort(),
      [fx.terminalHost, fx.providerSocket, fx.serveSocket, fx.providerHosts].sort(),
    );
    const plan = planBubblewrapPrivateStateMounts({
      locations: orvletPrivateStateLocations({}, fx.home),
      writableRoots: [fx.task, fx.temporary],
      hostFolders: found,
    });
    for (const folder of found) assert.ok(plan.hiddenFolders.includes(folder), folder);
    const args = bubblewrapPrivateStateArgs(plan);
    for (const folder of found) {
      const index = args.indexOf(folder);
      assert.ok(index > 0 && args[index - 1] === "--tmpfs", `${folder} gets an empty tmpfs`);
    }
  } finally {
    rmSync(fx.home, { recursive: true, force: true });
  }
});

test("a bubblewrap spawn hides existing host folders after binding the temporary folder", async () => {
  const fx = hostFixture();
  const workspace = join(fx.home, "project");
  const previousDataBase = process.env.ORVLET_DATA_BASE_DIR;
  const previousHerdSocket = process.env[HERD_SOCKET_ENV];
  process.env.ORVLET_DATA_BASE_DIR = fx.home;
  delete process.env[HERD_SOCKET_ENV];
  try {
    for (const mode of ["read-only", "workspace-write"] as const) {
      for (const network of ["off", "on"] as const) {
        const prepared = await prepareSandboxedSpawn({
          enforcement: "bubblewrap",
          bubblewrapPath: "/usr/bin/bwrap",
          mode,
          network,
          workspaceRoot: workspace,
          homeDir: fx.home,
          tmpDir: fx.temporary,
          platform: "linux",
        });
        const args = prepared.prefixArgs;
        const temporaryBind = args.findIndex(
          (arg, index) => arg === "--bind-try" && args[index + 1] === fx.temporary,
        );
        assert.ok(temporaryBind >= 0, `${mode}/${network}: the temporary folder is writable`);
        for (const folder of [fx.terminalHost, fx.providerSocket, fx.serveSocket, fx.providerHosts]) {
          const index = args.findIndex((arg, i) => arg === "--tmpfs" && args[i + 1] === folder);
          assert.ok(index > temporaryBind, `${mode}/${network}: ${folder} is hidden after the binds`);
        }
        for (const name of ["orvlet-th-notes", "orvlet-serve-501-extra", "orvlet-th-2-abc", "orvlet-th-3-def"]) {
          assert.equal(args.includes(join(fx.temporary, name)), false, `${mode}/${network}: ${name}`);
        }
      }
    }
  } finally {
    if (previousDataBase === undefined) delete process.env.ORVLET_DATA_BASE_DIR;
    else process.env.ORVLET_DATA_BASE_DIR = previousDataBase;
    if (previousHerdSocket === undefined) delete process.env[HERD_SOCKET_ENV];
    else process.env[HERD_SOCKET_ENV] = previousHerdSocket;
    rmSync(fx.home, { recursive: true, force: true });
  }
});

test(
  "bubblewrap commands cannot read or plant into host folders",
  { skip: !canRun },
  async () => {
    const fx = hostFixture();
    try {
      const hostFolders = await findBubblewrapHostFolders({
        temporaryFolders: [fx.temporary],
        storageRoots: orvletStorageRoots({}, fx.home),
      });
      const result = runInSandbox(
        fx.home,
        [fx.task, fx.temporary],
        [
          `cat ${join(fx.terminalHost, "token")}; echo "[terminal]"`,
          `cat ${join(fx.providerHosts, "engine.json")}; echo "[provider]"`,
          `echo planted > ${join(fx.terminalHost, "planted")} 2>/dev/null; echo "[plant]"`,
          `echo ok > ${join(fx.temporary, "plain.txt")} && echo "temp-written"`,
        ].join("; "),
        hostFolders,
      );
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stdout, /SECRET/u);
      assert.match(result.stdout, /temp-written/u);
      assert.equal(existsSync(join(fx.terminalHost, "planted")), false, "nothing reaches the real folder");
    } finally {
      rmSync(fx.home, { recursive: true, force: true });
    }
  },
);
