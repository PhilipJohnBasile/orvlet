// Deduplicates pnpm-nested copies of the exact same `name@version` package (for example
// `undici@7.25.0` and `pngjs@7.0.0`) without ever merging differing versions.
import { readFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";

const PACKAGE_JSON_FILE = "package.json";

async function readNamedPackage(file, packageName, cache) {
  for (
    let directory = dirname(file);
    directory !== dirname(directory);
    directory = dirname(directory)
  ) {
    const manifestPath = resolve(directory, PACKAGE_JSON_FILE);
    if (!cache.has(directory)) {
      cache.set(
        directory,
        readFile(manifestPath, "utf8").then(
          (text) => {
            const manifest = JSON.parse(text);
            return typeof manifest.name === "string" && typeof manifest.version === "string"
              ? { root: directory, name: manifest.name, version: manifest.version }
              : undefined;
          },
          () => undefined,
        ),
      );
    }
    const pkg = await cache.get(directory);
    if (pkg && pkg.name === packageName) return pkg;
  }
  return undefined;
}

export function createExactPackageDedupePlugin({ packageNames }) {
  const escaped = packageNames.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const filter = new RegExp(`^(?:${escaped.join("|")})(?:/|$)`);
  const extractName = (specifier) => {
    const parts = specifier.split("/");
    return specifier.startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
  };
  return {
    name: "orvlet-exact-package-dedupe",
    setup(builder) {
      const canonicalRoots = new Map();
      const cache = new Map();
      builder.onResolve({ filter }, async (args) => {
        if (args.pluginData?.orvletExactPkgResolving) return;
        const resolved = await builder.resolve(args.path, {
          importer: args.importer,
          resolveDir: args.resolveDir,
          kind: args.kind,
          pluginData: { orvletExactPkgResolving: true },
        });
        if (resolved.errors.length || resolved.external) return resolved;
        const pkgName = extractName(args.path);
        const pkg = await readNamedPackage(resolved.path, pkgName, cache);
        if (!pkg) return resolved;
        const key = `${pkg.name}@${pkg.version}`;
        if (!canonicalRoots.has(key)) canonicalRoots.set(key, pkg.root);
        return {
          ...resolved,
          path: resolve(canonicalRoots.get(key), relative(pkg.root, resolved.path)),
          pluginData: args.pluginData,
        };
      });
    },
  };
}
