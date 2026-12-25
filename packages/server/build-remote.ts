import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { build, type Plugin } from "esbuild";
import { validateRemoteServerBundle } from "./buildRemoteValidation.js";
import { resolveServerBundleVersion } from "./remoteBuildVersion.js";
import { loadBuiltinProviderConfig } from "../../scripts/builtin-provider-config.mjs";
import { stageThirdPartyNotices } from "../../scripts/third-party-notices.mjs";

// The desktop compares this with its release identity; a mismatch redeploys the server on every connect.
const version = resolveServerBundleVersion();
const { content: orvletBuiltinProviderConfigJson } = await loadBuiltinProviderConfig();

/**
 * Let esbuild bundle node-pty's JS code normally, but keep .node native
 * addon files as external requires. node-pty's loadNativeModule() searches
 * for `./build/Release/pty.node` relative to itself, which matches our
 * deploy layout on the remote.
 *
 * CJS output instead of ESM: node-pty relies heavily on __dirname, which does not exist in ESM,
 * so CJS output works out of the box without any polyfill.
 */
const nativeAddonPlugin: Plugin = {
  name: "native-addon",
  setup(build) {
    // Mark all .node files as external — they can't be bundled
    build.onResolve({ filter: /\.node$/ }, (args) => ({
      path: args.path,
      external: true,
    }));
  },
};

/**
 * The remote deploy ships the native `pty.node` from `@lydell/node-pty-<platform>`, whose
 * `pty.resize` takes pixel arguments. Bundling Microsoft's `node-pty` JavaScript next to that
 * binary calls the old 3-argument form and every terminal resize fails ("Usage: pty.resize(fd,
 * cols, rows, xPixel, yPixel)"). The JavaScript wrapper must come from the same lydell package
 * as the binary; its `lib` is platform independent, so one platform package supplies it.
 */
const lydellNodePtyEntry = createRequire(import.meta.url).resolve("@lydell/node-pty-linux-x64");
const lydellNodePtyPlugin: Plugin = {
  name: "lydell-node-pty",
  setup(build) {
    build.onResolve({ filter: /^node-pty$/ }, () => ({ path: lydellNodePtyEntry }));
    // The posix-only lydell package omits the Windows terminal, which is only required on win32;
    // remote targets here are macOS and Linux.
    build.onResolve({ filter: /^\.\/windowsTerminal$/ }, () => ({ path: "./windowsTerminal", external: true }));
  },
};

const buildResult = await build({
  entryPoints: ["src/entry-stdio.ts"],
  bundle: true,
  outfile: "dist/remote/orvlet-server.cjs",
  platform: "node",
  format: "cjs",
  target: "node22",
  plugins: [lydellNodePtyPlugin, nativeAddonPlugin],
  // CJS has no import.meta.*, so a banner injects equivalent variables and define rewrites them,
  // preventing esbuild from synthesizing empty `var import_meta = {}` fallbacks.
  banner: {
    js: [
      'var __import_meta_url = require("node:url").pathToFileURL(__filename).href;',
      "var __import_meta_dirname = __dirname;",
      'var __import_meta_resolve = (specifier) => require("node:url").pathToFileURL(require("node:module").createRequire(__filename).resolve(specifier)).href;',
    ].join(" "),
  },
  define: {
    "import.meta.url": "__import_meta_url",
    "import.meta.dirname": "__import_meta_dirname",
    "import.meta.filename": "__filename",
    "import.meta.resolve": "__import_meta_resolve",
    __ORVLET_VERSION__: JSON.stringify(version),
    __ORVLET_BUILTIN_PROVIDER_CONFIG_JSON__: JSON.stringify(orvletBuiltinProviderConfigJson),
  },
  metafile: true,
});

const remoteBundleSource = readFileSync("dist/remote/orvlet-server.cjs", "utf-8");
const bundledInputs = Object.keys(buildResult.metafile.inputs);
validateRemoteServerBundle({ bundledInputs, source: remoteBundleSource });
// Fix: the remote single-file bundle embeds third-party code, so dist/remote must be accompanied by a complete notice.
await stageThirdPartyNotices("dist/remote");

console.log("Built dist/remote/orvlet-server.cjs");
