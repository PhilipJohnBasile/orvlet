// Bundles the extension into dist/extension.js (CommonJS, Node, `vscode` provided by VS Code).
// Everything else, including the shared bridge client and zod, is bundled; nothing is downloaded.
import { build } from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export async function buildExtension({ minify = true } = {}) {
  await build({
    entryPoints: [path.join(root, "src", "extension.ts")],
    outfile: path.join(root, "dist", "extension.js"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node18",
    external: ["vscode"],
    minify,
    sourcemap: false,
    legalComments: "eof",
    logLevel: "warning",
  });
  return path.join(root, "dist", "extension.js");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = await buildExtension();
  console.log(`Built ${path.relative(process.cwd(), out)}`);
}
