import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const packageRoot = resolve(import.meta.dirname, "..");

// see browser-use-plugin/scripts/build.mjs for the same-name fix: esbuild's ESM output
// `__require` shim in ESM: `require` is not available in scope; @orvlet/core traces into the CJS dependency (yaml →
// require("process") would be wrong at the **module evaluation stage**, and the plugin host's await import() fails directly,
// Registers as 0 tools; the model side cannot see mcp__node_repl__js at all. The injection is actually createRequire.
const nodeRequireBanner = `import { createRequire as __orvletCreateRequire } from "node:module";
const require = __orvletCreateRequire(import.meta.url);`;

export const buildNodeReplHostBundle = async ({
  outfile = resolve(packageRoot, "dist", "mcp", "server.js"),
} = {}) => {
  await mkdir(dirname(outfile), { recursive: true });
  await build({
    banner: { js: nodeRequireBanner },
    bundle: true,
    entryPoints: [resolve(packageRoot, "src", "server.ts")],
    format: "esm",
    legalComments: "none",
    outfile,
    platform: "node",
    target: "node24",
  });
  return { outfile };
};

// It was written here as `file://${process.argv[1]}`.
// On Windows, argv[1] is `C:\...\build.mjs`, while import.meta.url is
// `file:///C:/.../build.mjs`, so the two are never equal — screenshots are imported
// as a pure module and do nothing on their own: building "succeeded" with no product,
// until the dev guard reported "build succeeded without required MCP runtime".
// browser-use's same-named script and the other repo entry points use pathToFileURL;
// I missed this place when packing.
const entryPath = process.argv[1];
if (entryPath && import.meta.url === pathToFileURL(entryPath).href) {
  const { outfile } = await buildNodeReplHostBundle();
  console.log(`[node-repl-host] ${outfile}`);
}
