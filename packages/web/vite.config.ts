import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { thirdPartyNoticesVitePlugin } from "../../scripts/third-party-notices.mjs";
// When Vite config is loaded in Node, it cannot import the @orvlet/shared root entry.
// The root entry includes NodeNext-style re-exports; Node looks for the actual .js files and fails during the bootstrap phase.

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const { version } = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf-8"));

function resolveOrvletEnv(value: string | undefined): "test" | "production" {
  return value?.trim().toLowerCase() === "production" ? "production" : "test";
}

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
  // `.env*` files only supply build constants; an ORVLET_ENV set in the process environment takes precedence.
  const env = { ...loadEnv(mode, REPO_ROOT, ""), ...process.env };
  const orvletEnv = resolveOrvletEnv(env.ORVLET_ENV);

  return {
    plugins: [sharedShikiData(false), react(), tailwindcss(), thirdPartyNoticesVitePlugin()],
    resolve: {
      alias: {
        // Fix: @ resolution fails in the UI component library.
        // Root cause: `packages/ui` source is bundled directly into the web app by Vite, but the web app itself declares no `@` alias to `packages/ui/src`,
        // So imports like "@/components/lib/utils" will not resolve during the build phase and report errors at runtime.
        // Add the alias to the consuming Vite config, leaving existing component source code unchanged and minimizing impact.
        "@": resolve(__dirname, "../ui/src"),
        // Recharts depends on `d3-shape@3.x`; the latter requires the `path` export from `d3-path`.
        // hoisted `node_modules` may expose d3-shape's old neighboring `d3-path@1.x` to Vite pre-bundling,
        // causing dependency optimization to fail for both table/Web dev; explicitly pointing to the root `3.x` entry fixes the resolution boundaries.
        "d3-path": resolve(__dirname, "../../node_modules/d3-path/src/index.js"),
      },
      dedupe: ["react", "react-dom", "lucide-react", "shiki", "shiki/core", "@shikijs/langs", "@shikijs/themes"],
    },
    server: {
      port: 5173,
      proxy: {
        // Proxy /ws and /api requests to the agent server (default 127.0.0.1:3030, loopback only).
        "/ws": { target: "ws://127.0.0.1:3030", ws: true },
        "/api": { target: "http://127.0.0.1:3030" },
      },
    },
    optimizeDeps: {
      // Repair: a clear addition in the pre-building stage of dependency react The entrance, avoid rolldown Analysis `react/jsx-runtime`
      // / `react/jsx-dev-runtime` When returning to the untouched route caused by loading failure ( UNLOADABLE_DEPENDENCY).
      include: ["react", "react-dom", "react/jsx-runtime", "react/jsx-dev-runtime"],
    },
    worker: {
      plugins: () => [sharedShikiData(true), {
        name: "orvlet:worker-treeshaking",
        options(options) {
          return {
            ...options,
            treeshake: options.input === resolve(REPO_ROOT, "packages/ui/src/workers/highlight.worker.ts"),
          };
        },
      }],
    },
    define: {
      __ORVLET_VERSION__: JSON.stringify(version),
      __ORVLET_COMMIT__: JSON.stringify(env.ORVLET_COMMIT || "unknown"),
      __ORVLET_ENV__: JSON.stringify(orvletEnv),
    },
    build: {
      // Production is not exposed to browsing products sourceMappingURL, Avoids client side-reducing of the business code.
      sourcemap: mode === "production" ? "hidden" : true,
      modulePreload: {
        // Keep index.html lean on HTTP/1.1 loopback: avoid emitting 280+ speculative modulepreload
        // tags that contend with the main entry script and CSS on the 6-socket per-origin budget.
        resolveDependencies: (_filename, deps, { hostType }) =>
          hostType === "html" ? deps.filter((dep) => dep.endsWith(".css")) : deps,
      },
    },
  };
});
