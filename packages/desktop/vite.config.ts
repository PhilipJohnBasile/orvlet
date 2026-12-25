import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, extname, isAbsolute, resolve } from "node:path";
import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { getBuildMetadata } from "./scripts/build-metadata.mjs";
import { rendererContentSecurityPolicyPlugin } from "./scripts/renderer-content-security-policy.mjs";
import { resolveDesktopProductFlavor } from "./scripts/desktop-product-identity.mjs";

const buildMetadata = getBuildMetadata();
const desktopRequire = createRequire(import.meta.url);

interface IstanbulInstrumenter {
  instrumentSync(sourceCode: string, filename: string): string;
  lastFileCoverage(): unknown;
  lastSourceMap(): object | null;
}

interface IstanbulLibInstrument {
  createInstrumenter(options: {
    autoWrap: boolean;
    compact: boolean;
    coverageGlobalScope: string;
    coverageGlobalScopeFunc: boolean;
    esModules: boolean;
    parserPlugins: string[];
    preserveComments: boolean;
    produceSourceMap: boolean;
  }): IstanbulInstrumenter;
}

const { createInstrumenter } = desktopRequire("istanbul-lib-instrument") as IstanbulLibInstrument;

function resolveInstalledPackageRoot(packageName: string): string {
  return dirname(desktopRequire.resolve(`${packageName}/package.json`));
}

export const desktopRendererDependencyAliases = {
  // pnpm hoisted/package-local The layout will change with the installation of the configuration; hard coding node_modules The child path
  // will give Rolldown Depending on optimization react/jsx-runtime Waiting for the entrance to resolve the non-existent location.
  // through Node Analyze real installed root directory, both retained lists React runtime, Compatible is different node-linker.
  react: resolveInstalledPackageRoot("react"),
  "react-dom": resolveInstalledPackageRoot("react-dom"),
  "lucide-react": resolveInstalledPackageRoot("lucide-react"),
} as const;

function resolveOrvletEnv(value: string | undefined): "test" | "production" {
  return value?.trim().toLowerCase() === "production" ? "production" : "test";
}

function createE2EUIRendererCoveragePlugin(repoRoot: string): Plugin {
  const sourceRoots = [
    resolve(repoRoot, "packages/ui/src"),
    resolve(repoRoot, "packages/desktop/src/renderer"),
  ].map(normalizePathForVite);
  const instrumenter = createInstrumenter({
    autoWrap: true,
    compact: false,
    coverageGlobalScope: "globalThis",
    coverageGlobalScopeFunc: false,
    esModules: true,
    parserPlugins: ["typescript", "jsx"],
    preserveComments: true,
    produceSourceMap: true,
  });
  const baselineCoverage: Record<string, unknown> = {};
  const baselinePath = resolve(
    repoRoot,
    "packages/desktop/out/renderer/e2e-coverage-baseline.json",
  );

  return {
    name: "orvlet:e2e-ui-source-coverage",
    enforce: "pre",
    transform(sourceCode, id, options) {
      if (options?.ssr || id.startsWith("\0")) {
        return null;
      }
      const filename = stripViteRequestQuery(id);
      const absoluteFilename = isAbsolute(filename) ? filename : resolve(repoRoot, filename);
      const normalizedFilename = normalizePathForVite(absoluteFilename);
      if (!shouldInstrumentE2EUISource(normalizedFilename, sourceRoots)) {
        return null;
      }

      // post-transform Additional dependency Vite/React/esbuild The fusion sourcemap,
      // It will be produced after JS Covered to Projects import, interface Wait TS Source code on line.
      // First of all, the original TS/TSX AST Give it back, give it again Vite Composite and guarantee coverage map It contains only real running time codes.
      const code = instrumenter.instrumentSync(sourceCode, normalizedFilename);
      baselineCoverage[normalizedFilename] = JSON.parse(
        JSON.stringify(instrumenter.lastFileCoverage()),
      );
      return {
        code,
        map: instrumenter.lastSourceMap(),
      };
    },
    closeBundle() {
      // Read-only Page __coverage__ It will never be loaded lazy chunk Disappeared, the division was reduced.
      // coverage build will be complete renderer graph The Zero Life map left to suite reporter and fusion.
      mkdirSync(dirname(baselinePath), { recursive: true });
      writeFileSync(baselinePath, `${JSON.stringify(baselineCoverage, null, 2)}\n`, "utf-8");
    },
  };
}

function shouldInstrumentE2EUISource(filename: string, sourceRoots: string[]) {
  return (
    isCoverageSourceFile(filename) &&
    !filename.includes("/node_modules/") &&
    !isDeclarationFile(filename) &&
    !isTestSourceFile(filename) &&
    sourceRoots.some((sourceRoot) => isInsidePath(filename, sourceRoot))
  );
}

function isCoverageSourceFile(filename: string) {
  return [".cts", ".cjs", ".js", ".jsx", ".mjs", ".mts", ".ts", ".tsx"].includes(extname(filename));
}

function isDeclarationFile(filename: string) {
  return /\.d\.[cm]?ts$/u.test(filename);
}

function isTestSourceFile(filename: string) {
  return /\.(?:spec|test)\.[cm]?[jt]sx?$/u.test(filename);
}

function isInsidePath(filename: string, directory: string) {
  return filename === directory || filename.startsWith(`${directory}/`);
}

function normalizePathForVite(path: string) {
  return path.replaceAll("\\", "/");
}

function stripViteRequestQuery(id: string) {
  return id.split("?")[0] ?? id;
}

// Vite builds workers separately. Give the curated data modules public ES entries so
// both graphs import the same files, including any shared embedded grammars.
function sharedShikiData(worker: boolean): Plugin {
  return {
    name: "orvlet:shared-shiki-data",
    enforce: "pre",
    apply: "build",
    async resolveId(source, importer) {
      if (!importer?.endsWith("/shikiCoreLanguages.ts")) return;
      const match = /^@shikijs\/(langs|themes)\/([a-z0-9-]+)$/u.exec(source);
      if (!match) return;
      const fileName = `shiki-${match[1]}-${match[2]}.js`;
      if (worker) return { id: `./${fileName}`, external: "absolute" };
      const resolved = await this.resolve(source, importer, { skipSelf: true });
      if (!resolved) this.error(`Cannot resolve ${source}`);
      this.emitFile({ type: "chunk", id: resolved.id, fileName: `assets/${fileName}`, preserveSignature: "strict" });
      return resolved;
    },
  };
}

export default defineConfig(({ mode }) => {
  // `.env*` Only the link constant is provided; the current product environment is based on the start script or CI Injection ORVLET_ENV.
  const env = { ...loadEnv(mode, "../..", ""), ...process.env };
  const repoRoot = resolve(__dirname, "../..");
  const orvletEnv = resolveOrvletEnv(env.ORVLET_ENV);
  // Installation package identity and back-end environment separation; renderer Use it to decide whether to display the update entrance.
  const orvletProductFlavor = resolveDesktopProductFlavor({
    ...process.env,
    ...env,
    ORVLET_ENV: orvletEnv,
  });
  const e2eCoverageEnabled =
    env.ORVLET_E2E_COVERAGE === "1" || process.env.ORVLET_E2E_COVERAGE === "1";
  const e2eStoreBridgeEnabled =
    env.VITE_ORVLET_E2E_STORE_BRIDGE === "1" || process.env.VITE_ORVLET_E2E_STORE_BRIDGE === "1";
  const plugins = [
    ...(e2eCoverageEnabled ? [createE2EUIRendererCoveragePlugin(repoRoot)] : []),
    sharedShikiData(false),
    // Content Security Policy meta tag for every HTML entry (specs/standalone-desktop.md, "Renderer security").
    rendererContentSecurityPolicyPlugin(),
    react(),
    tailwindcss(),
  ];

  return {
    root: "src/renderer",
    plugins,
    resolve: {
      alias: {
        // fix UI In the component library @ An analysis failed.
        // The cause of the problem: desktop It will be packed directly packages/ui The source code, but now Vite Configuration not known @ should be directed packages/ui/src,
        // causes spinner, alert The internal imports of the components are completely ineffective during the construction.
        // Here in the consumer end supplement other names, more stable than one-to-one component imports, and can also web The end remains consistent.
        "@": resolve(__dirname, "../ui/src"),
        ...desktopRendererDependencyAliases,
        // Recharts through d3-shape to read d3-path of Path to export; hoisted node_modules
        // It may be left d3-shape/node_modules/d3-path@1.x, Vite Pre-building will prioritize the old package and report Missing export.
        // here to take d3-path Fixed to the root 3.x The entrance, ensuring that the desktop end depends on optimization and disclosure when running consistent.
        "d3-path": resolve(__dirname, "../../node_modules/d3-path/src/index.js"),
      },
      dedupe: ["react", "react-dom", "lucide-react", "shiki", "shiki/core", "@shikijs/langs", "@shikijs/themes"],
    },
    server: { port: 5174, strictPort: true },
    define: {
      __ORVLET_VERSION__: JSON.stringify(buildMetadata.appVersion),
      __ORVLET_COMMIT__: JSON.stringify(buildMetadata.buildCommitId),
      __ORVLET_BUILD_TIME__: JSON.stringify(buildMetadata.buildTime),
      __ORVLET_ENV__: JSON.stringify(orvletEnv),
      __ORVLET_PRODUCT_FLAVOR__: JSON.stringify(orvletProductFlavor),
      __ORVLET_LOCAL_DEVELOPMENT_RUNTIME__: JSON.stringify(mode !== "production"),
      // E2E store bridge Only by WDIO Open the variable and avoid the ORVLET_ENV=test The product environment is mistaken as a test mode of operation.
      "import.meta.env.VITE_ORVLET_E2E_STORE_BRIDGE": JSON.stringify(
        e2eStoreBridgeEnabled ? "1" : "",
      ),
    },
    // Electron using file:// Protocol loading the page, the resource route must be the relative route, otherwise it will be ERR_FILE_NOT_FOUND
    base: "./",
    worker: {
      plugins: () => [sharedShikiData(true), {
        name: "orvlet:worker-treeshaking",
        options(options) {
          // Diffs and MapLibre register listeners via side-effect-only package imports.
          // Keep the established behavior of all other workers, including vendor workers.
          return {
            ...options,
            treeshake: options.input === resolve(repoRoot, "packages/ui/src/workers/highlight.worker.ts"),
          };
        },
      }],
    },
    build: {
      outDir: "../../out/renderer",
      emptyOutDir: true,
      // Production package is directly exposed sourceMappingURL, Attackers can restore the business source code on the client side.
      // Production of use hidden sourcemap: local/Release process reserve .map, Not exposed to the input of the product.
      sourcemap: mode === "production" ? "hidden" : true,
      rollupOptions: {
        output: {
          codeSplitting: {
            minSize: 512_000,
            groups: [
              { name: "settings-model-library", test: /\/ui\/src\/settings\/model-library\//u, entriesAware: true },
              { name: "conversation-composer", test: /\/ui\/src\/v4\/composer\//u, entriesAware: true },
              { name: "lexical-editor", test: /\/node_modules\/(?:@lexical\/|lexical\/)/u, entriesAware: true },
            ],
          },
        },
        // Multiple entrance: Main window + Process Monitoring
        input: {
          index: resolve(__dirname, "src/renderer/index.html"),
          "resource-manager": resolve(__dirname, "src/renderer/resource-manager.html"),
          // Quick Entry panel (specs/desktop-windows.md).
          "quick-entry": resolve(__dirname, "src/renderer/quick-entry.html"),
          // Companion pet overlay (specs/companion-pet-overlay.md).
          "companion-pet": resolve(__dirname, "src/renderer/companion-pet.html"),
        },
      },
    },
  };
});
