import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { defineConfig } from "tsup";
// The tsup config itself gets bundled; the build tools need it to keep its original file location, and it cannot be relocated after bundling.
const { loadBuiltinProviderConfig } = await import(
  pathToFileURL(resolve(import.meta.dirname, "../../scripts/builtin-provider-config.mjs")).href
);
const { stageThirdPartyNotices } = await import(
  pathToFileURL(resolve(import.meta.dirname, "../../scripts/third-party-notices.mjs")).href
);

// The tsup config may be loaded from different cwd values, relative to the repo root's package.json directory.
const rootPackageJsonPath = resolve(import.meta.dirname, "../../package.json");
const { resolveReleaseIdentity } = await import(
  pathToFileURL(resolve(import.meta.dirname, "../../scripts/release-version.mjs")).href
);
// The release identity (orvletReleaseVersion when declared), matching what the desktop reports.
const version: string = resolveReleaseIdentity(JSON.parse(readFileSync(rootPackageJsonPath, "utf-8"))).appVersion;

const { environment: orvletEnv, content: orvletBuiltinProviderConfigJson } =
  await loadBuiltinProviderConfig();

export const SERVER_HTTP_DEFINES = {
  __ORVLET_VERSION__: JSON.stringify(version),
  __ORVLET_ENV__: JSON.stringify(orvletEnv),
  __ORVLET_BUILTIN_PROVIDER_CONFIG_JSON__: JSON.stringify(orvletBuiltinProviderConfigJson),
};

function createSharedDefines() {
  return SERVER_HTTP_DEFINES;
}

export const SERVER_HTTP_EXTERNAL_DEPENDENCIES = [
  "ssh2",
  "node-pty",
  "undici",
  // node-forge internally does a dynamic require("crypto"); after the server entry is bundled as ESM, Node reports
  // Dynamic require of "crypto" is not supported; here we use the same external strategy as the desktop main/host build.
  "node-forge",
  "yaml",
  // The services feedback log compression path imports the CJS package yazl; after bundling into ESM
  // At runtime, require("fs") is a dynamic require and entry-http crashes on startup; keep it external so Node loads it natively.
  "yazl",
];

export default defineConfig({
  onSuccess: async () => {
    await stageThirdPartyNotices(resolve(import.meta.dirname, "dist"));
  },
  entry: { "entry-http": "src/entry-http.ts" },
  outDir: "dist",
  clean: true,
  minify: process.env.NODE_ENV === "production",
  format: "esm",
  platform: "node",
  target: "node22",
  // The workspace package exports point to .ts source code, which node cannot load directly at runtime, so it must be bundled in
  noExternal: [
    /^@orvlet\/shared(?:\/.*)?$/,
    "@orvlet/rpc",
    /^@orvlet\/services(?:\/.*)?$/,
    "@orvlet/client",
  ],
  // ssh2 / node-pty include .node native addons, which esbuild cannot handle.
  // CJS dependencies like undici will break after being bundled into ESM
  // Dynamic require("assert") / require("util") / require("url"); Node's ESM wrapper directly reports Dynamic require not supported.
  // The HTTP server case keeps them as external dependencies, loaded natively by Node; the remote single-file bundle is still handled by build-remote.ts.
  external: SERVER_HTTP_EXTERNAL_DEPENDENCIES,
  define: createSharedDefines(),
  // esbuild doesn't recognize es2025 in tsconfig.json; a dedicated tsconfig.build.json eliminates the warning
  tsconfig: "tsconfig.build.json",
});
