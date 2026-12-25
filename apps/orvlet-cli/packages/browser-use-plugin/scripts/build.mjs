import { chmod, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const defaultPackageRoot = resolve(import.meta.dirname, "..");
const executableFileMode = 0o755;

// When bundling with format: "esm", esbuild replaces require() in CJS dependencies with a single __require shim:
//   typeof require !== "undefined" ? require : (name) => { throw Error('Dynamic require of "' + name + '" is not supported') }
// ESM has no module-level require, so this shim always takes the wrong branch.
// The eager import of @orvlet/core from tool/handlers/write.js -> memory/origin-session.js and the CJS of
// yaml; require("process") inside yaml just hits the shim, causing dist/mcp/server.js at **module evaluation stage**
// to throw `Dynamic require of "process" is not supported`; the plugin host's await import() fails directly,
// manifesting as mcp.server.closed / mcp.server.failed, with 0 registered tools; the model side cannot see mcp__node_repl__js at all.
// The injection is a real createRequire, letting the shim fall back to an available require (the product is still ESM).
// A second bundle is added for: browser-client currently has no CJS dependency, but the same ESM product is then pulled into one
// CJS dependency, which will explode the same way during the load phase.
const nodeRequireBanner = `import { createRequire as __orvletCreateRequire } from "node:module";
const require = __orvletCreateRequire(import.meta.url);`;

const createBundleOptions = ({ entryPoint, outfile }) => ({
  banner: {
    js: nodeRequireBanner,
  },
  bundle: true,
  entryPoints: [entryPoint],
  format: "esm",
  legalComments: "none",
  outfile,
  platform: "node",
  target: "node24",
});

/**
 * Build entry reused by the scripts and smoke test, ensuring the same set of esbuild options as the released product.
 */
export const buildBrowserUsePluginBundles = async ({
  packageRoot = defaultPackageRoot,
  browserClientOutfile = resolve(packageRoot, "scripts", "browser-client.mjs"),
} = {}) => {
  // The node_repl host product is built and carried by @orvlet/node-repl-host itself; this package only outputs browser-client.
  await mkdir(dirname(browserClientOutfile), { recursive: true });
  await build(
    createBundleOptions({
      entryPoint: resolve(packageRoot, "src", "browser-client.ts"),
      outfile: browserClientOutfile,
    }),
  );
  await chmod(browserClientOutfile, executableFileMode);
  return { browserClientOutfile };
};

const entryPath = process.argv[1];
if (entryPath && import.meta.url === pathToFileURL(entryPath).href) {
  await buildBrowserUsePluginBundles();
}
