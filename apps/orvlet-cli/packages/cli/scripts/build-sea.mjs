import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveSpawnRuntimeOptions } from "../../../../../scripts/spawn-command.mjs";
import { resolveDownloadedNodeBinary } from "./sea-node-download.mjs";
import { assertSeaNodeProvenance } from "./sea-build-preflight.mjs";
import { stageNodeNotices } from "../../../../../scripts/third-party-notices.mjs";
import {
  adHocCodesignArgs,
  hostTarget,
  isHostTarget,
  nodeReleaseArtifact,
  nodeReleaseUrl,
  outputBinaryName,
  parseBuildSeaArgs,
  postjectArgsForTarget,
  shouldAdHocSignMacTarget,
  supportedTargets,
} from "./sea-targets.mjs";
import { collectSeaTuiAssets } from "./sea-tui-assets.mjs";
import { collectSeaOfficialPluginAssets } from "./sea-official-plugin-assets.mjs";
import { collectSeaRuntimeToolAssets } from "./sea-runtime-tool-assets.mjs";
import { prepareSeaRuntimeToolAssets } from "./sea-runtime-tool-prepare.mjs";
import { collectSeaPlaywrightAssets } from "./sea-playwright-assets.mjs";
import { collectSeaProviderConfigAssets } from "./sea-provider-config-assets.mjs";

export {
  adHocCodesignArgs,
  hostTarget,
  isHostTarget,
  nodeReleaseArtifact,
  nodeReleaseUrl,
  outputBinaryName,
  parseBuildSeaArgs,
  postjectArgsForTarget,
  shouldAdHocSignMacTarget,
  supportedTargets,
};

const usage = `Usage:
  node scripts/build-sea.mjs
  node scripts/build-sea.mjs --target linux-x64 --target darwin-arm64
  node scripts/build-sea.mjs --targets linux-x64,darwin-arm64
  node scripts/build-sea.mjs --all
  node scripts/build-sea.mjs --node-binary linux-x64=/abs/path/node

Supported targets:
  ${supportedTargets.join(", ")}
`;

const root = resolve(import.meta.dirname, "../../..");
const repositoryRoot = resolve(root, "../..");
const cliRoot = resolve(import.meta.dirname, "..");
const dist = resolve(cliRoot, "dist");
const cliBundle = resolve(dist, "orvlet.cjs");
const seaBlobForTarget = (target) => resolve(dist, `orvlet-${target}.sea.blob`);
const seaConfigForTarget = (target) => resolve(dist, `sea-config-${target}.json`);
const seaAssetStagingForTarget = (target) => resolve(dist, "sea-assets", target);
const nodeCache = resolve(dist, "sea-node-cache");
const sentinelFusePrefix = "NODE_SEA_FUSE_";

export const resolvePostjectBin = ({ startDirectory = cliRoot } = {}) => {
  const executable = "postject";
  let directory = startDirectory;

  // pnpm hoisted The arrangement will take postject Put it to the warehouse node_modules, rather than CLI under the bag.
  // from CLI Pack the directory to the top, avoid SEA Building depends on a certain type of installation layout.
  while (true) {
    const candidate = resolve(directory, "node_modules", ".bin", executable);
    if (existsSync(candidate)) return candidate;

    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
};

const commandText = (command, args) => [command, ...args].join(" ");

const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, {
    cwd: cliRoot,
    encoding: "utf8",
    stdio: "inherit",
    ...options,
    ...resolveSpawnRuntimeOptions(command),
  });

  if (result.error) {
    throw new Error(`${commandText(command, args)} failed: ${result.error.message}`, {
      cause: result.error,
    });
  }

  if (result.status !== 0) {
    throw new Error(`${commandText(command, args)} failed`);
  }
};

const findSeaFuse = async (binary) => {
  const contents = await readFile(binary, "latin1");
  const match = contents.match(/NODE_SEA_FUSE_[a-z0-9]+:0/i);

  if (!match) {
    throw new Error(
      `Could not find a NODE_SEA_FUSE marker in ${binary}. ` +
        "Use an official Node.js binary with SEA support, or fall back to `pnpm build`.",
    );
  }

  return match[0].replace(/:0$/, "");
};

const resolveNodeBinary = async ({ nodeBinaries, nodeVersion, target }) => {
  const explicitBinary = nodeBinaries[target];

  if (explicitBinary) {
    if (!existsSync(explicitBinary)) {
      throw new Error(`Configured Node.js binary for ${target} does not exist: ${explicitBinary}`);
    }

    console.log(`[sea] using ${target} Node.js binary ${explicitBinary}`);
    return explicitBinary;
  }

  return resolveDownloadedNodeBinary({
    nodeCache,
    nodeVersion,
    target,
  });
};

const prepareSeaBlob = async (target, nodeVersion, { useCodeCache = false } = {}) => {
  const seaBlob = seaBlobForTarget(target);
  const seaConfig = seaConfigForTarget(target);
  await prepareSeaRuntimeToolAssets({
    root: repositoryRoot,
    target,
  });
  const { assets: tuiAssets, manifest: tuiManifest } = await collectSeaTuiAssets({
    root,
    stagingDirectory: seaAssetStagingForTarget(target),
    target,
  });
  const { assets: pluginAssets, manifest: pluginManifest } = await collectSeaOfficialPluginAssets({
    requireRuntime: true,
    root,
    stagingDirectory: seaAssetStagingForTarget(`${target}-official-plugins`),
  });
  const { assets: runtimeToolAssets, manifest: runtimeToolManifest } =
    await collectSeaRuntimeToolAssets({
      root: repositoryRoot,
      stagingDirectory: seaAssetStagingForTarget(`${target}-runtime-tools`),
      target,
    });
  const { assets: playwrightAssets, manifest: playwrightManifest } =
    await collectSeaPlaywrightAssets({
      root,
      stagingDirectory: seaAssetStagingForTarget(`${target}-playwright`),
      target,
    });
  const providerConfigAssets = await collectSeaProviderConfigAssets({ root: repositoryRoot });
  const nodeLicensePath = await stageNodeNotices(seaAssetStagingForTarget(`${target}-node`), nodeVersion, repositoryRoot);

  await writeFile(
    seaConfig,
    JSON.stringify(
      {
        assets: {
          ...tuiAssets,
          ...pluginAssets,
          ...runtimeToolAssets,
          ...playwrightAssets,
          ...providerConfigAssets,
          "orvlet-node-license": nodeLicensePath,
        },
        disableExperimentalSEAWarning: true,
        main: "dist/orvlet.cjs",
        output: `dist/orvlet-${target}.sea.blob`,
        // V8 code cache for the main script (specs/standalone-desktop.md, "Agent startup compile
        // cache"). The cache is only valid for the exact Node build that generates the blob, so it is
        // on only for the host target with the downloaded Node of this same version.
        useCodeCache,
        useSnapshot: false,
      },
      null,
      2,
    ),
  );

  console.log(
    `[sea] generating SEA blob for ${target} with ${tuiManifest.files.length} TUI assets, ${pluginManifest.plugins.length} official plugins, ${runtimeToolManifest.tools.length} runtime tools, and ${playwrightManifest.files.length} Playwright assets`,
  );
  run(process.execPath, ["--experimental-sea-config", seaConfig]);
  return seaBlob;
};

const removeMacSignatureForInjection = (target, binaryPath) => {
  if (!shouldAdHocSignMacTarget(target)) return;

  console.log("[sea] removing macOS signature before injection");
  run("codesign", ["--remove-signature", binaryPath]);
};

const adHocSignMacBinary = (target, binaryPath) => {
  if (!shouldAdHocSignMacTarget(target)) return;

  console.log("[sea] ad-hoc signing macOS binary after injection");
  run("codesign", adHocCodesignArgs(binaryPath));
};

const smokeTestHostTarget = async (target, binaryPath) => {
  if (isHostTarget(target)) {
    const storageRoot = await mkdtemp(join(tmpdir(), "orvlet-sea-smoke-"));
    try {
      const env = {
        ...process.env,
        ORVLET_STORAGE_DIR: storageRoot,
      };
      delete env.ORVLET_BFS_BINARY;
      delete env.ORVLET_RG_BINARY;
      delete env.ORVLET_UGREP_BINARY;
      run(binaryPath, ["--version"], {
        env,
      });
      // `--version` answers from the banner fast path (specs/cli-startup-performance.md), so also
      // initialize the whole bundle once. Runtime-tool extraction goes to the temporary home.
      run(binaryPath, ["exec", "--help"], {
        env: { ...env, HOME: storageRoot, XDG_CACHE_HOME: join(storageRoot, ".cache") },
        stdio: ["ignore", "ignore", "inherit"],
      });
    } finally {
      await rm(storageRoot, {
        force: true,
        recursive: true,
      });
    }
    return;
  }

  console.log(`[sea] skipping smoke test for foreign target ${target}`);
};

/** Code cache only when the blob generator (this Node) is the runtime injected into the binary. */
export const shouldUseSeaCodeCache = ({ nodeBinaries = {}, target }) =>
  isHostTarget(target) && !nodeBinaries[target];

const buildTarget = async ({ nodeBinaries, nodeVersion, postjectBin, target }) => {
  const binaryPath = resolve(dist, outputBinaryName(target));
  const seaBlob = await prepareSeaBlob(target, nodeVersion, {
    useCodeCache: shouldUseSeaCodeCache({ nodeBinaries, target }),
  });
  const targetNodeBinary = await resolveNodeBinary({
    nodeBinaries,
    nodeVersion,
    target,
  });

  console.log(`[sea] building ${target} -> ${binaryPath}`);
  await copyFile(targetNodeBinary, binaryPath);
  await chmod(binaryPath, 0o755);
  // The same original is included --licenses, Also followed dist Provided, single file upload is still available to complete material.
  await stageNodeNotices(dist, nodeVersion, repositoryRoot);

  const sentinelFuse = await findSeaFuse(binaryPath);
  if (!sentinelFuse.startsWith(sentinelFusePrefix)) {
    throw new Error(`Unexpected SEA fuse marker in ${binaryPath}: ${sentinelFuse}`);
  }

  removeMacSignatureForInjection(target, binaryPath);
  run(postjectBin, postjectArgsForTarget({ binaryPath, seaBlob, sentinelFuse, target }));
  adHocSignMacBinary(target, binaryPath);
  await smokeTestHostTarget(target, binaryPath);
  console.log(`[sea] binary written to ${binaryPath}`);
};

export const main = async (argv = process.argv.slice(2)) => {
  const options = parseBuildSeaArgs(argv);

  if (options.help) {
    console.log(usage);
    return;
  }

  if (!existsSync(cliBundle)) {
    throw new Error("Missing dist/orvlet.cjs. Run `pnpm build` first.");
  }
  const postjectBin = resolvePostjectBin();
  if (!postjectBin) {
    throw new Error("Missing postject. Run `pnpm install` before `pnpm sea`.");
  }

  const nodeVersion = process.versions.node;
  await assertSeaNodeProvenance({ nodeVersion, repositoryRoot });
  for (const target of options.targets) {
    await buildTarget({
      nodeBinaries: options.nodeBinaries,
      nodeVersion,
      postjectBin,
      target,
    });
  }
};

const entryPath = process.argv[1];
if (entryPath && import.meta.url === pathToFileURL(entryPath).href) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
