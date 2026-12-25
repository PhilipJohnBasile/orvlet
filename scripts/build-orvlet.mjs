#!/usr/bin/env node
import { loadEndpointEnv } from "./load-endpoint-env.mjs";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { resolveReleaseIdentity } from "./release-version.mjs";
import { assertReleasePathPrivacy } from "../packages/desktop/scripts/mac-release-paths.mjs";

import {
  copyRuntimeNodeModules,
  patchNodePtyPrebuilds,
  stageTuiRuntime,
} from "./orvlet-distribution/assets.mjs";
import { installScriptSource } from "./orvlet-distribution/installer.mjs";

const root = resolve(import.meta.dirname, "..");
const defaultOutDir = resolve(root, "dist", "orvlet");
const defaultBaseUrl = (await loadEndpointEnv()).ORVLET_DIST_BASE_URL?.trim() || "";
const packageDirName = "orvlet";
const usage = `Usage:
  pnpm build:orvlet
  node scripts/build-orvlet.mjs --skip-build
  node scripts/build-orvlet.mjs --version 2026.10.3.1
  node scripts/build-orvlet.mjs --out-dir dist/orvlet
  node scripts/build-orvlet.mjs --base-url <your-release-url>

Options:
  --skip-build        Reuse existing web/server/agent build outputs.
  --compile-tui-addon Compile all terminal helper targets locally on an Apple Silicon Mac.
  --version <text>    Release version. Defaults to root orvletReleaseVersion.
  --out-dir <path>    Output directory. Defaults to dist/orvlet.
  --base-url <url>    Where you host the release; install.sh downloads from here.
                      Required (or ORVLET_DIST_BASE_URL in .env); there is no default.
  --help, -h          Show this help.
`;

function readArgValue(argv, arg, index) {
  if (arg.includes("=")) {
    return {
      nextIndex: index,
      value: arg.slice(arg.indexOf("=") + 1),
    };
  }
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`Missing value for ${arg}`);
  }
  return {
    nextIndex: index + 1,
    value,
  };
}

function parseArgs(argv) {
  const options = {
    baseUrl: defaultBaseUrl,
    help: false,
    outDir: defaultOutDir,
    skipBuild: false,
    compileTuiAddon: false,
    version: undefined,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (arg === "--skip-build") {
      options.skipBuild = true;
      continue;
    }
    if (arg === "--compile-tui-addon") {
      options.compileTuiAddon = true;
      continue;
    }
    if (arg === "--version" || arg.startsWith("--version=")) {
      const { nextIndex, value } = readArgValue(argv, arg, index);
      options.version = value;
      index = nextIndex;
      continue;
    }
    if (arg === "--out-dir" || arg.startsWith("--out-dir=")) {
      const { nextIndex, value } = readArgValue(argv, arg, index);
      options.outDir = resolve(root, value);
      index = nextIndex;
      continue;
    }
    if (arg === "--base-url" || arg.startsWith("--base-url=")) {
      const { nextIndex, value } = readArgValue(argv, arg, index);
      options.baseUrl = value.endsWith("/") ? value : `${value}/`;
      index = nextIndex;
      continue;
    }
    throw new Error(`Unknown option "${arg}". Run with --help for usage.`);
  }

  return options;
}

function commandText(command, args) {
  return [command, ...args].join(" ");
}

function run(command, args, options = {}) {
  console.log(`[orvlet] ${commandText(command, args)}`);
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: "inherit",
    ...options,
  });
  if (result.error) {
    throw new Error(`${commandText(command, args)} failed: ${result.error.message}`, {
      cause: result.error,
    });
  }
  if (result.status !== 0) {
    throw new Error(`${commandText(command, args)} failed`);
  }
}

async function readJson(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

async function sha256File(file) {
  const hash = createHash("sha256");
  hash.update(await readFile(file));
  return hash.digest("hex");
}

async function assertFile(file, label) {
  const fileStat = await stat(file).catch(() => null);
  if (!fileStat?.isFile()) {
    throw new Error(`Missing ${label}: ${file}`);
  }
}

async function assertDirectory(directory, label) {
  const directoryStat = await stat(directory).catch(() => null);
  if (!directoryStat?.isDirectory()) {
    throw new Error(`Missing ${label}: ${directory}`);
  }
}

async function buildOutputs(skipBuild) {
  if (skipBuild) {
    console.log("[orvlet] skipping build; reusing existing outputs");
    return;
  }

  run("pnpm", ["--filter", "@orvlet/cli...", "build"]);
  // The packaged TUI resolves compiled shared modules even when the app imports their source.
  run("pnpm", ["exec", "tsc", "-b", "packages/shared"]);
  await rm(resolve(root, "packages", "server", "dist"), {
    force: true,
    recursive: true,
  });
  run("pnpm", ["--filter", "@orvlet/server", "build"]);
  run("pnpm", ["--filter", "@orvlet/web", "build"]);
}

async function stageOrvletPackage({ packageRoot, version, compileTuiAddon }) {
  const release = resolveReleaseIdentity({
    version: version.split(".").slice(0, 3).join("."), orvletReleaseVersion: version,
  });
  const webDist = resolve(root, "packages", "web", "dist");
  const serverDist = resolve(root, "packages", "server", "dist");
  const agentBundle = resolve(root, "apps", "orvlet-cli", "packages", "cli", "dist", "orvlet.cjs");
  const agentProvider = resolve(root, "apps/orvlet-cli/packages/cli/dist/provider");

  await assertDirectory(webDist, "web dist");
  await assertDirectory(serverDist, "server dist");
  await assertFile(resolve(serverDist, "entry-http.js"), "server HTTP entry");
  await assertFile(agentBundle, "agent app-server bundle");
  await assertFile(resolve(agentProvider, "orvlet-builtin.json"), "Agent provider config");

  await rm(packageRoot, {
    force: true,
    recursive: true,
  });
  await mkdir(packageRoot, {
    recursive: true,
  });

  await cp(webDist, resolve(packageRoot, "web"), {
    recursive: true,
  });
  await cp(serverDist, resolve(packageRoot, "server"), {
    recursive: true,
  });
  await mkdir(resolve(packageRoot, "agent"), {
    recursive: true,
  });
  await cp(agentBundle, resolve(packageRoot, "agent", "orvlet.cjs"));
  // The extracted CLI resolves its bundled provider relative to its own entry point.
  await cp(agentProvider, resolve(packageRoot, "agent/provider"), { recursive: true });
  await cp(
    resolve(root, "apps/orvlet-cli/packages/cli/dist/THIRD-PARTY-NOTICES.md"),
    resolve(packageRoot, "agent/THIRD-PARTY-NOTICES.md"),
  );
  await chmod(resolve(packageRoot, "agent", "orvlet.cjs"), 0o755);

  await stageTuiRuntime(packageRoot, { compileTuiAddon });
  await copyRuntimeNodeModules(packageRoot);
  await patchNodePtyPrebuilds(packageRoot);

  await mkdir(resolve(packageRoot, "bin"), {
    recursive: true,
  });
  const runner = resolve(packageRoot, "bin", "orvlet.mjs");
  await cp(resolve(root, "scripts/orvlet-distribution/runner.mjs"), runner);
  await chmod(runner, 0o755);

  await writeFile(
    resolve(packageRoot, "package.json"),
    JSON.stringify(
      {
        name: "orvlet-runtime",
        private: true,
        type: "module",
        version: release.packageVersion,
        orvletReleaseVersion: release.appVersion,
      },
      null,
      2,
    ),
  );
}

async function createTarball({ packageParent, releaseDir, tarballName }) {
  await mkdir(releaseDir, {
    recursive: true,
  });
  const tarball = resolve(releaseDir, tarballName);
  await rm(tarball, {
    force: true,
  });
  const { stdout } = await promisify(execFile)("tar", ["--version"]);
  const ownership = stdout.includes("bsdtar")
    ? ["--uid", "0", "--gid", "0", "--uname", "root", "--gname", "root",
      "--no-mac-metadata", "--no-xattrs", "--no-acls", "--no-fflags"]
    : ["--owner=0", "--group=0", "--numeric-owner", "--no-xattrs", "--no-acls"];
  run("tar", ["-czf", tarball, ...ownership, "-C", packageParent, packageDirName], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  return tarball;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options.help && !options.baseUrl)
    throw new Error("Configure ORVLET_DIST_BASE_URL in .env or pass --base-url");
  if (options.help) {
    console.log(usage);
    return;
  }

  const rootPackageJson = await readJson(resolve(root, "package.json"));
  const version = options.version ?? resolveReleaseIdentity(rootPackageJson).appVersion;
  if (!version || typeof version !== "string") {
    throw new Error("Unable to resolve Orvlet version.");
  }

  await buildOutputs(options.skipBuild);

  const outDir = options.outDir;
  const workDir = resolve(outDir, ".work");
  const packageParent = workDir;
  const packageRoot = resolve(packageParent, packageDirName);
  const releaseDir = resolve(outDir, "releases", version);
  const tarballName = `${packageDirName}-${version}.tar.gz`;

  await rm(workDir, {
    force: true,
    recursive: true,
  });
  await stageOrvletPackage({
    packageRoot,
    version,
    compileTuiAddon: options.compileTuiAddon,
  });
  await assertReleasePathPrivacy({ app: packageRoot, workspace: root });
  const tarball = await createTarball({
    packageParent,
    releaseDir,
    tarballName,
  });
  const sha256 = await sha256File(tarball);
  await writeFile(resolve(releaseDir, "sha256.txt"), `${sha256}  ${tarballName}\n`);

  await writeFile(
    resolve(outDir, "latest.json"),
    JSON.stringify(
      {
        baseUrl: options.baseUrl,
        createdAt: new Date().toISOString(),
        name: "orvlet",
        sha256,
        tarball: tarballName,
        version,
      },
      null,
      2,
    ),
  );
  const installScript = resolve(outDir, "install.sh");
  await writeFile(installScript, installScriptSource(options.baseUrl));
  await chmod(installScript, 0o755);
  await rm(workDir, {
    force: true,
    recursive: true,
  });

  console.log(`[orvlet] release directory: ${outDir}`);
  console.log(`[orvlet] tarball: ${tarball}`);
  console.log(`[orvlet] sha256: ${sha256}`);
}

await main();
