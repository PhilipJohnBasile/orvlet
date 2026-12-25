import { readFileSync } from "node:fs";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { readThirdPartyNotices, stageThirdPartyNotices } from "../../../../../scripts/third-party-notices.mjs";
import { basename, dirname, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { createLazyTypeScriptPlugin, embedLazyTypeScriptSources } from "./lazy-typescript-plugin.mjs";
import { createBarrelDebarrelPlugin } from "./barrel-debarrel-plugin.mjs";
import { createExactPackageDedupePlugin } from "./exact-package-dedupe-plugin.mjs";
export { createExactPackageDedupePlugin };
import { stageBuiltinProviderConfig } from "../../../../../scripts/builtin-provider-config.mjs";
import { resolveReleaseIdentity } from "../../../../../scripts/release-version.mjs";

const cliRoot = resolve(import.meta.dirname, "..");
const projectRoot = resolve(cliRoot, "../..");
const executableFileMode = 0o755;
const packageJsonFile = "package.json";
const rootPackageVersionError = "Root package.json must define a non-empty string version.";
const desktopAgentBuildFlag = "--desktop-agent";
export const resolveBuildExternal = () => [
  "@orvlet/tui",
  "playwright-core",
  "koffi",
  "node-pty",
  // Native structural search engine, loaded lazily (specs/patch-and-structural-edit-tools.md).
  "@ast-grep/napi",
];

export const readZodBuildVersion = async () => {
  const sharedPackage = JSON.parse(
    await readFile(resolve(projectRoot, "../../packages/shared/package.json"), "utf8"),
  );
  const version = sharedPackage.dependencies?.zod;
  if (typeof version !== "string" || !/^4\.\d+\.\d+$/.test(version)) {
    throw new Error("packages/shared must pin one exact Zod v4 version.");
  }
  return version;
};

async function readZodPackage(file, cache) {
  for (
    let directory = dirname(file);
    directory !== dirname(directory);
    directory = dirname(directory)
  ) {
    if (basename(directory) !== "zod") continue;
    if (!cache.has(directory)) {
      cache.set(
        directory,
        readFile(resolve(directory, "package.json"), "utf8").then((text) => {
          const manifest = JSON.parse(text);
          if (manifest.name !== "zod" || typeof manifest.version !== "string") {
            throw new Error(`Invalid Zod package metadata: ${directory}`);
          }
          return { root: directory, version: manifest.version };
        }),
      );
    }
    return cache.get(directory);
  }
  return undefined;
}

function assertZodVersion(pkg, expectedV4Version) {
  if (pkg.version.startsWith("4.") && pkg.version !== expectedV4Version) {
    throw new Error(`Expected Zod v4 ${expectedV4Version}, found ${pkg.version}: ${pkg.root}`);
  }
}

export async function assertZodBundleIdentity(metafile, { workingDirectory, expectedV4Version }) {
  if (!metafile) throw new Error("Zod bundle validation requires an esbuild metafile.");
  const packages = new Map();
  const cache = new Map();
  for (const input of Object.keys(metafile.inputs)) {
    if (!/(?:^|[/\\])zod[/\\]/.test(input)) continue;
    const pkg = await readZodPackage(resolve(workingDirectory, input), cache);
    if (!pkg) continue;
    assertZodVersion(pkg, expectedV4Version);
    const previous = packages.get(pkg.version);
    if (previous && previous !== pkg.root) {
      throw new Error(`Duplicate Zod ${pkg.version} in bundle: ${previous}, ${pkg.root}`);
    }
    packages.set(pkg.version, pkg.root);
  }
}

export function createZodDedupePlugin({ expectedV4Version }) {
  return {
    name: "orvlet-zod-dedupe",
    setup(builder) {
      const packages = new Map();
      const cache = new Map();
      // hoisted Installation may leave the same byte to multiple consumers, different routes Zod.
      // First, it is necessary to analyze the original consumer version and exports, Install roots, not to put on v3 alias becoming v4.
      builder.onResolve({ filter: /^zod(?:\/|$)/ }, async (args) => {
        if (args.pluginData?.orvletZodResolving) return;
        const resolved = await builder.resolve(args.path, {
          importer: args.importer,
          resolveDir: args.resolveDir,
          kind: args.kind,
          pluginData: { orvletZodResolving: true },
        });
        if (resolved.errors.length || resolved.external) return resolved;
        const pkg = await readZodPackage(resolved.path, cache);
        if (!pkg) throw new Error(`Cannot identify resolved Zod package: ${resolved.path}`);
        assertZodVersion(pkg, expectedV4Version);
        if (!packages.has(pkg.version)) packages.set(pkg.version, pkg.root);
        return {
          ...resolved,
          // retain exports The selected entrance and .js/.cjs, No more use require.resolve Rewrite the conditions.
          path: resolve(packages.get(pkg.version), relative(pkg.root, resolved.path)),
          pluginData: args.pluginData,
        };
      });
      builder.onEnd(async (result) => {
        if (result.errors.length) return;
        await assertZodBundleIdentity(result.metafile, {
          workingDirectory: builder.initialOptions.absWorkingDir ?? process.cwd(),
          expectedV4Version,
        });
      });
    },
  };
}

export const readRootPackageVersion = async ({ root = projectRoot } = {}) => {
  const packageJson = JSON.parse(await readFile(resolve(root, packageJsonFile), "utf8"));

  if (typeof packageJson.version !== "string" || packageJson.version.trim() === "") {
    throw new Error(rootPackageVersionError);
  }

  return resolveReleaseIdentity(packageJson).appVersion;
};

/**
 * Standalone update acceptance only (specs/cli-self-update.md, "Test builds"): the loopback test
 * release feed to embed, or `null` (every normal build). `orvlet update` still accepts it only as
 * plain http to this Mac with a valid key.
 */
export const resolveTestBuildReleaseFeed = (env = process.env) => {
  const url = env.ORVLET_TEST_BUILD_RELEASE_FEED_URL?.trim();
  const publicKey = env.ORVLET_TEST_BUILD_RELEASE_FEED_KEY?.trim();
  if (!url || !publicKey) return null;
  return { url, publicKey };
};

export const resolveBuildOptions = (args = [], env = process.env) => {
  const desktopAgent = args.includes(desktopAgentBuildFlag);
  const e2eCoverage = env.ORVLET_E2E_COVERAGE === "1";

  return {
    desktopAgent,
    // desktop-agent Normal release is still to be compressed and not carried map; E2E coverage
    // Special construction must keep the original symbol and source map, c8 can be displayed to each package of TS The source code.
    minify: desktopAgent && !e2eCoverage,
    sourcemap: e2eCoverage || !desktopAgent,
  };
};

export const readCliBuildVersion = ({ rootDirectory = projectRoot, desktopAgent = false } = {}) =>
  readRootPackageVersion({ root: desktopAgent ? resolve(rootDirectory, "../..") : rootDirectory });

/** `@orvlet/shared/<subpath>` aliases for every string export of packages/shared/package.json. */
export const resolveSharedSubpathAliases = (rootDirectory = projectRoot) => {
  const sharedRoot = resolve(rootDirectory, "../../packages/shared");
  const { exports: sharedExports = {} } = JSON.parse(
    readFileSync(resolve(sharedRoot, packageJsonFile), "utf8"),
  );
  return Object.fromEntries(
    Object.entries(sharedExports)
      .filter(([subpath, target]) => subpath.startsWith("./") && typeof target === "string")
      .map(([subpath, target]) => [`@orvlet/shared/${subpath.slice(2)}`, resolve(sharedRoot, target)]),
  );
};

export const resolveBuildAliases = ({
  cliDirectory = cliRoot,
  rootDirectory = projectRoot,
} = {}) => ({
  "@orvlet/shared-types": resolve(cliDirectory, "../shared-types/dist/index.js"),
  // plugin-host Startup requires only these independent entry points; it must not pass through the generic alias Re-seeking value shared The total entrance.
  "@orvlet/shared/runtime-env": resolve(rootDirectory, "../../packages/shared/src/runtimeEnv.ts"),
  "@orvlet/shared/mcp": resolve(rootDirectory, "../../packages/shared/src/mcp.ts"),
  "@orvlet/shared/runtime-tool-runtime": resolve(
    rootDirectory,
    "../../packages/shared/src/runtime-tool-runtime.ts",
  ),
  // esbuild alias Routes to import by the prefix. all shared subpath It must be clearly stated before the general entrance,
  // Otherwise, it will be erroneously analyzed `src/index.ts/<subpath>` and give Desktop agent/SEA The package failed.
  "@orvlet/shared/orvlet-protocol-v4": resolve(
    rootDirectory,
    "../../packages/shared/src/orvlet-protocol-v4/index.ts",
  ),
  // ModelSelection schema changed to shared After a single fact source, a new book route reference was added.
  // esbuild alias Repeat the pre-sign; if not accurately stated before the general entrance, it will be wrong
  // `src/index.ts/model-selection`, causes Desktop agent The package failed.
  "@orvlet/shared/model-selection": resolve(
    rootDirectory,
    "../../packages/shared/src/model-selection.ts",
  ),
  // Shared Model Schema Added subroads cannot be generalized alias Getting to index.ts The back.
  "@orvlet/shared/model-config": resolve(rootDirectory, "../../packages/shared/src/model-config.ts"),
  // The unusual boundaries of the process bootstrap Use this lightweight contract first; do not fall into shared The General Preview alias.
  "@orvlet/shared/process-diagnostic": resolve(
    rootDirectory,
    "../../packages/shared/src/process-diagnostic.ts",
  ),
  "@orvlet/shared/config-schema": resolve(
    rootDirectory,
    "../../packages/shared/src/config-schema.ts",
  ),
  "@orvlet/shared/workspace-hook-discovery": resolve(
    rootDirectory,
    "../../packages/shared/src/workspace-hook-discovery.ts",
  ),
  // review controller Directly WorkspaceHookMutationError Need to be accurate
  // alias (esbuild Previous PostPrevious The Rules of Write Up, The Lost Declaration Desktop agent/SEA The package failed.
  "@orvlet/shared/workspace-hook-mutation": resolve(
    rootDirectory,
    "../../packages/shared/src/workspace-hook-mutation.ts",
  ),
  // verdict Directly import Need to be accurate alias; Declaration will be generalized
  // "@orvlet/shared" Previous PostPrevious Written `src/index.ts/workspace-hook-review-monotonicity`,
  // Desktop agent/SEA The packaging failed.
  "@orvlet/shared/workspace-hook-review-monotonicity": resolve(
    rootDirectory,
    "../../packages/shared/src/workspace-hook-review-monotonicity.ts",
  ),
  // trust store file schema The new one after the fall subpath; Declaration will be generalized
  // "@orvlet/shared" Previous PostPrevious Written `src/index.ts/workspace-hook-trust-store-file`,
  // Desktop agent/SEA Packaging fails (with the above two categories there are rules).
  "@orvlet/shared/workspace-hook-trust-store-file": resolve(
    rootDirectory,
    "../../packages/shared/src/workspace-hook-trust-store-file.ts",
  ),
  // Command sandbox settings contract (specs/command-sandbox.md); needs its own exact alias.
  "@orvlet/shared/command-sandbox": resolve(
    rootDirectory,
    "../../packages/shared/src/command-sandbox.ts",
  ),
  // Approval reviewer settings and verdict contract (specs/approval-reviewer.md).
  "@orvlet/shared/approval-reviewer": resolve(
    rootDirectory,
    "../../packages/shared/src/approval-reviewer.ts",
  ),
  // Review changes contract and answer parser (specs/change-review.md).
  "@orvlet/shared/change-review": resolve(
    rootDirectory,
    "../../packages/shared/src/change-review.ts",
  ),
  // Per-task model routing and review loops (specs/model-routing-and-review-loops.md).
  "@orvlet/shared/task-routing": resolve(
    rootDirectory,
    "../../packages/shared/src/task-routing.ts",
  ),
  // Folder trust file contract (specs/tool-approvals.md, "Folder trust").
  "@orvlet/shared/folder-trust": resolve(
    rootDirectory,
    "../../packages/shared/src/folder-trust.ts",
  ),
  // Project MCP server approvals (specs/tool-approvals.md, "Project MCP servers").
  "@orvlet/shared/project-mcp-approval": resolve(
    rootDirectory,
    "../../packages/shared/src/project-mcp-approval.ts",
  ),
  // Config inheritance contract (specs/config-inheritance.md).
  "@orvlet/shared/config-inheritance": resolve(
    rootDirectory,
    "../../packages/shared/src/config-inheritance/index.ts",
  ),
  // Model cost estimation (packages/shared/src/model-cost.ts); needs its own exact alias.
  "@orvlet/shared/model-cost": resolve(rootDirectory, "../../packages/shared/src/model-cost.ts"),
  // Parent-death watchdog for detached command groups (specs/process-lifecycle.md).
  "@orvlet/shared/parent-death-watchdog": resolve(
    rootDirectory,
    "../../packages/shared/src/parent-death-watchdog.ts",
  ),
  // Every other subpath exported by packages/shared, so a new export cannot fall through to the
  // generic "@orvlet/shared" alias below (which would resolve to `src/index.ts/<subpath>`).
  ...resolveSharedSubpathAliases(rootDirectory),
  "@orvlet/shared/node": resolve(rootDirectory, "../../packages/shared/src/node.ts"),
  "@orvlet/shared": resolve(rootDirectory, "../../packages/shared/src/index.ts"),
  "@orvlet/core/injection-bench": resolve(cliDirectory, "../core/dist/permission/injection-bench/index.js"),
  "@orvlet/core": resolve(cliDirectory, "../core/dist/index.js"),
});

/**
 * The fast-path entry (src/fast-path.ts) bundled on its own as a script that defines
 * `__orvletFastPath`; buildCli places it in the banner, ahead of every bundled module.
 */
export const buildFastPathBanner = async ({ cliDirectory = cliRoot, define, rootDirectory = projectRoot }) => {
  const result = await build({
    alias: resolveBuildAliases({ cliDirectory, rootDirectory }),
    bundle: true,
    define,
    entryPoints: [resolve(cliDirectory, "src/fast-path.ts")],
    format: "iife",
    globalName: "__orvletFastPath",
    legalComments: "none",
    logLevel: "warning",
    platform: "node",
    target: "node24",
    write: false,
  });
  const [output] = result.outputFiles;
  if (!output) throw new Error("The CLI fast-path build produced no output.");
  return output.text.trim();
};

/** One line of plain JS, kept in the banner so it runs before the bundled modules. */
export const compileCachePrelude = [
  'try { if (process.env.ORVLET_NODE_COMPILE_CACHE_SCRUB === "1") { delete process.env.NODE_COMPILE_CACHE; delete process.env.ORVLET_NODE_COMPILE_CACHE_SCRUB; }',
  'const __orvletModule = require("node:module"); let __orvletSea = false; try { __orvletSea = require("node:sea").isSea(); } catch {}',
  'if (!__orvletSea && typeof __orvletModule.enableCompileCache === "function" && process.env.NODE_DISABLE_COMPILE_CACHE === undefined) {',
  'const __orvletPath = require("node:path"); const __orvletStorage = (process.env.ORVLET_STORAGE_DIR || "").trim() || __orvletPath.join(require("node:os").homedir(), ".orvlet");',
  '__orvletModule.enableCompileCache(__orvletPath.join(__orvletStorage, "cache", "node-compile-cache")); } } catch {}',
].join(" ");

export const buildCli = async ({
  cliDirectory = cliRoot,
  rootDirectory = projectRoot,
  minify = false,
  sourcemap = true,
  desktopAgent = false,
  env = process.env,
  version = readCliBuildVersion({ rootDirectory, desktopAgent }),
} = {}) => {
  const cliVersion = await version;
  const testReleaseFeed = resolveTestBuildReleaseFeed(env);
  if (testReleaseFeed) {
    console.warn(`[build] TEST BUILD: embedding the local test release feed ${testReleaseFeed.url}`);
  }
  const outfile = resolve(cliDirectory, "dist/orvlet.cjs");
  const sourcemapFile = `${outfile}.map`;
  const notices = await readThirdPartyNotices(resolve(rootDirectory, "../.."));

  await stageBuiltinProviderConfig({
    root: resolve(rootDirectory, "../.."),
    directory: resolve(cliDirectory, "dist/provider"),
    env,
  });

  const define = {
    __CLI_VERSION__: JSON.stringify(cliVersion),
    __ORVLET_VERSION__: JSON.stringify(cliVersion),
    // `null` unless a standalone update test build sets both variables (specs/cli-self-update.md).
    __ORVLET_TEST_RELEASE_FEED__: JSON.stringify(testReleaseFeed),
  };
  const fastPath = await buildFastPathBanner({ cliDirectory, define, rootDirectory });
  const lazyTypeScript = createLazyTypeScriptPlugin({ minify });

  // Node supplies these paths for both a CJS module and a SEA main script.
  const importMetaPrelude = [
    'var __orvletImportMetaUrl = require("node:url").pathToFileURL(__filename).href;',
    'var __orvletImportMetaResolve = (specifier) => require("node:url").pathToFileURL(require("node:module").createRequire(__filename).resolve(specifier)).href;',
  ].join("\n");
  await build({
    banner: {
      // SEA with ordinary CLI Open entrance; the declaration must be Agent It can be read independently before initialization and the depression of the original resources.
      // The compile-cache prelude (specs/standalone-desktop.md, "Agent startup compile cache") runs first:
      // it drops a NODE_COMPILE_CACHE that the desktop set only for this process, then enables Node's
      // V8 compile cache in the local storage root for modules loaded after this point. It never
      // touches the network, and any failure leaves startup unchanged. Then `--version`, `--help` and
      // `completion` answer from the fast path before any bundled module initializes
      // (specs/cli-startup-performance.md).
      js: `#!/usr/bin/env node\n"use strict";\n${compileCachePrelude}\n${fastPath}\nvar __orvletFastPathExit;\nif (process.argv.length === 3 && process.argv[2] === "--licenses") { const sea = require("node:sea"); const nodeNotice = sea.isSea() ? "\\n\\n## Bundled Node.js runtime\\n\\n" + sea.getAsset("orvlet-node-license", "utf8") : ""; process.stdout.write(${JSON.stringify(notices.toString("utf8"))} + nodeNotice, () => process.exit(0)); } else if ((__orvletFastPathExit = __orvletFastPath.runCliFastPath(process.argv.slice(2), process.stdout, process.stderr)) !== undefined) { process.exitCode = __orvletFastPathExit; } else {\n${importMetaPrelude}`,
    },
    footer: { js: "}" },
    bundle: true,
    define: {
      ...define,
      "import.meta.url": "__orvletImportMetaUrl",
      "import.meta.dirname": "__dirname",
      "import.meta.filename": "__filename",
      "import.meta.resolve": "__orvletImportMetaResolve",
      // The Vite-only E2E store bridge treats missing env as disabled.
      "import.meta.env": "undefined",
    },
    entryPoints: [resolve(cliDirectory, "src/main.ts")],
    // Ink 7 and yoga-layout use top-level await, so the CJS CLI bundle loads the TUI
    // through Node's native dynamic import path instead of forcing esbuild to lower it.
    // playwright-core Depending on operation package assets and require.resolve, compared to the bundle must be kept outside.
    // managed headless adapter Only in obvious --browser-use=headless Delayed charging, no effect app-server/Normal CLI.
    // koffi Dynamic according to the current platform require originally `.node` Documentation; the Union shall give esbuild Over all
    // Platform products and report directly "No loader is configured for .node". while running continues to be charged from the dependent package,
    // SEA Resources by build-sea of native asset The collection phase is processed separately.
    external: resolveBuildExternal(),
    format: "cjs",
    // The table app Integrated only orvlet.cjs, previous desktop-agent Construction of reuse CLI the product of the product,
    // Not compressed and will leave indicated to unpacked copies sourcemap. The table agent Models of compression JS, At the same time retained
    // Functional/Avoid dependence name Diagnosis and logic of registration esbuild Identifier compression effect.
    keepNames: minify,
    legalComments: "none",
    logLevel: "info",
    minify,
    metafile: true,
    plugins: [
      createBarrelDebarrelPlugin({
        barrels: [
          {
            specifier: "@orvlet/shared",
            barrelFile: resolve(rootDirectory, "../../packages/shared/src/index.ts"),
            packageRoot: resolve(rootDirectory, "../../packages/shared"),
          },
          {
            specifier: "@orvlet/services/node",
            barrelFile: resolve(rootDirectory, "../../packages/services/src/node.ts"),
            packageRoot: resolve(rootDirectory, "../../packages/services"),
          },
        ],
      }),
      createZodDedupePlugin({ expectedV4Version: await readZodBuildVersion() }),
      createExactPackageDedupePlugin({ packageNames: ["undici", "pngjs"] }),
      lazyTypeScript.plugin,
    ],
    outfile,
    platform: "node",
    sourcemap,
    // The packaged desktop still runs this app-server bundle in Electron's Node 24.14 runtime;
    // standalone and remote-host Node runtimes use Node 26.12. Compile to the desktop floor.
    target: "node24",
    alias: resolveBuildAliases({ cliDirectory, rootDirectory }),
  });

  await writeFile(outfile, embedLazyTypeScriptSources(await readFile(outfile, "utf8"), lazyTypeScript.sources));

  if (!sourcemap) {
    await rm(sourcemapFile, { force: true });
  }

  await chmod(outfile, executableFileMode);

  // The installed `bin` entry (row 1727, specs/agent-cli-comparison-row-1727.md): a tiny launcher
  // that answers `--version`, `--help` and `completion` from the fast path and only requires the
  // bundle for everything else. Node must parse `dist/orvlet.cjs` before its own banner can run, so
  // answering the fast path *inside* the bundle still pays the whole parse — measured at 250 ms and
  // 219 MB against a field median of 35 ms and 32 MB. The launcher parses in milliseconds, and a
  // real invocation pays one extra `require` of the same process (no second spawn).
  const binFile = resolve(cliDirectory, "dist/orvlet-bin.cjs");
  await writeFile(
    binFile,
    [
      "#!/usr/bin/env node",
      '"use strict";',
      compileCachePrelude,
      fastPath,
      "var __orvletFastPathExit;",
      "if ((__orvletFastPathExit = __orvletFastPath.runCliFastPath(process.argv.slice(2), process.stdout, process.stderr)) !== undefined) {",
      "  process.exitCode = __orvletFastPathExit;",
      "} else {",
      '  require("./orvlet.cjs");',
      "}",
      "",
    ].join("\n"),
  );
  await chmod(binFile, executableFileMode);

  await stageThirdPartyNotices(resolve(cliDirectory, "dist"), resolve(rootDirectory, "../.."));
};

const entryPath = process.argv[1];
if (entryPath && import.meta.url === pathToFileURL(entryPath).href) {
  await buildCli(resolveBuildOptions(process.argv.slice(2)));
}
