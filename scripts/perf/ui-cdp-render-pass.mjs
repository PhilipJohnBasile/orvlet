// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

const hash = (text) => createHash("sha256").update(text).digest("hex");

export function readCounters(metrics, names) {
  const values = Object.fromEntries(metrics.map(({ name, value }) => [name, value]));
  for (const name of names) {
    if (!Number.isFinite(values[name])) throw new Error(`CDP counter unavailable: ${name}`);
  }
  return values;
}

// This function is serialized into Chromium. It cannot depend on Node bindings.
export async function renderIteration(count) {
  const bench = globalThis.__orvletPerfBench;
  if (typeof bench?.step !== "function") throw new Error("Fixture did not register __orvletPerfBench.step()");
  const root = document.getElementById("root");
  if (!root) throw new Error("Fixture is missing its render root.");
  const phases = { stream: 0, expand: 0, collapse: 0 };
  let mutations = 0;
  const observer = new MutationObserver((changes) => { mutations += changes.length; });
  observer.observe(root, { childList: true, subtree: true, characterData: true, attributes: true });
  const frame = () => new Promise((done) => requestAnimationFrame(done));
  let previous = await frame();
  const frames = [];
  try {
    for (let i = 0; i < count; i++) {
      const phase = await bench.step();
      if (typeof phase === "string" && Object.hasOwn(phases, phase)) phases[phase]++;
      const stamp = await frame();
      frames.push(stamp - previous);
      previous = stamp;
    }
  } finally {
    observer.disconnect();
  }
  if (!mutations || !root.childElementCount) throw new Error("Fixture produced no rendered DOM activity.");
  return { frames, evidence: { steps: count, phases, mutations } };
}

export function validateRenderedIteration(evidence, reasoning) {
  const { steps, phases } = evidence;
  if (reasoning && (steps !== 40 || phases.stream !== 20 || phases.expand !== 10 || phases.collapse !== 10)) {
    throw new Error("Incomplete reasoning stream and fold iteration.");
  }
}

export async function buildFixture({ repoRoot, entryPath, artifactDir, files, overrides }) {
  const [{ build, preview }, { default: react }, { default: tailwindcss }] = await Promise.all([
    import("vite"), import("@vitejs/plugin-react"), import("@tailwindcss/vite"),
  ]);
  const entry = resolve(repoRoot, entryPath);
  const sources = new Set([entry, ...files.map((filename) => resolve(repoRoot, filename))]);
  const modules = {};
  await mkdir(artifactDir, { recursive: true });
  await writeFile(join(artifactDir, "index.html"), '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module" src="/bench-entry.tsx"></script>');
  const dist = join(artifactDir, "dist");
  await build({
    root: artifactDir, configFile: false, base: "./", logLevel: "warn",
    plugins: [{
      name: "orvlet-benchmark-source", enforce: "pre",
      async load(id) {
        if (!sources.has(id)) return null;
        const source = overrides?.get(id) ?? await readFile(id, "utf8");
        modules[relative(repoRoot, id)] = hash(source);
        return source;
      },
    }, react(), tailwindcss()],
    resolve: { alias: { "@": resolve(repoRoot, "packages/ui/src"), "/bench-entry.tsx": entry } },
    build: { outDir: dist, emptyOutDir: true, minify: true, chunkSizeWarningLimit: 10000 },
  });
  for (const path of [entry, ...(overrides?.keys() ?? [])]) {
    if (!modules[relative(repoRoot, path)]) throw new Error("Unused benchmark module: " + relative(repoRoot, path));
  }
  const server = await preview({
    root: artifactDir, configFile: false, build: { outDir: dist }, preview: { host: "127.0.0.1", port: 0 },
  });
  return { server, modules };
}
