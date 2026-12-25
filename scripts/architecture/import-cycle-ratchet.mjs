// The `import-cycles` ratchet (specs/code-quality-gates.md, "Import cycles"): for every workspace
// package source root, the files that import each other in a cycle are counted from the relative
// imports between its own files (value and type imports, re-exports, `import()` calls and types).
// Counts are strongly connected components with more than one file (or a file importing itself) and
// the files inside them, which do not depend on traversal order. The check fails when a root has more
// files in cycles than `import-cycle-baseline.json` allows, or as many files in more groups;
// `pnpm architecture:cycles:update` rewrites the baseline.
import { promises as fs } from "node:fs";
import path from "node:path";
import { moduleSpecifiersOf } from "./restricted-import-rule.mjs";
import { posix } from "./policy.mjs";

export const IMPORT_CYCLE_BASELINE = "scripts/architecture/import-cycle-baseline.json";
const SOURCE = /\.(ts|tsx|mts|cts)$/u;
const SKIP = /(\.d\.ts|\.test\.(ts|tsx|mts)|\.spec\.(ts|tsx))$/u;

async function sourceRoots(cwd) {
  const roots = [];
  for (const parent of ["packages", "apps/orvlet-cli/packages", "extensions"]) {
    let names = [];
    try {
      names = await fs.readdir(path.join(cwd, parent));
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      const src = path.join(cwd, parent, name, "src");
      try {
        if ((await fs.stat(src)).isDirectory()) roots.push(posix(path.relative(cwd, src)));
      } catch {
        /* a package without src/ has nothing to count */
      }
    }
  }
  return roots;
}

async function filesUnder(dir) {
  const out = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await filesUnder(full)));
    else if (SOURCE.test(entry.name) && !SKIP.test(entry.name)) out.push(full);
  }
  return out;
}

function resolveRelative(from, specifier, known) {
  if (!specifier.startsWith(".")) return null;
  const base = path.resolve(path.dirname(from), specifier);
  const stem = base.replace(/\.(js|jsx|mjs|cjs)$/u, "");
  for (const candidate of [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}/index.ts`, `${stem}/index.tsx`]) {
    if (known.has(candidate)) return candidate;
  }
  return null;
}

/** Strongly connected components (Tarjan, iterative) of a graph given as Map<node, node[]>. */
function components(edges) {
  let index = 0;
  const indexOf = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const result = [];
  for (const start of edges.keys()) {
    if (indexOf.has(start)) continue;
    const work = [[start, 0]];
    indexOf.set(start, index);
    low.set(start, index++);
    stack.push(start);
    onStack.add(start);
    while (work.length > 0) {
      const frame = work[work.length - 1];
      const [node, i] = frame;
      const next = edges.get(node) ?? [];
      if (i < next.length) {
        frame[1] += 1;
        const target = next[i];
        if (!indexOf.has(target)) {
          indexOf.set(target, index);
          low.set(target, index++);
          stack.push(target);
          onStack.add(target);
          work.push([target, 0]);
        } else if (onStack.has(target)) low.set(node, Math.min(low.get(node), indexOf.get(target)));
        continue;
      }
      work.pop();
      if (work.length > 0) {
        const parent = work[work.length - 1][0];
        low.set(parent, Math.min(low.get(parent), low.get(node)));
      }
      if (low.get(node) === indexOf.get(node)) {
        const component = [];
        let member;
        do {
          member = stack.pop();
          onStack.delete(member);
          component.push(member);
        } while (member !== node);
        result.push(component);
      }
    }
  }
  return result;
}

/** { root: { sccs, files, largest } } for every package source root. */
export async function measureImportCycles(cwd) {
  const measured = {};
  for (const root of await sourceRoots(cwd)) {
    const files = await filesUnder(path.join(cwd, root));
    const known = new Set(files);
    const edges = new Map();
    for (const file of files) {
      const source = await fs.readFile(file, "utf8");
      const targets = new Set();
      for (const { specifier } of moduleSpecifiersOf(file, source)) {
        const target = resolveRelative(file, specifier, known);
        if (target) targets.add(target);
      }
      edges.set(file, [...targets].sort());
    }
    const cyclic = components(edges).filter(
      (component) => component.length > 1 || (edges.get(component[0]) ?? []).includes(component[0]),
    );
    if (cyclic.length === 0) {
      measured[root] = { sccs: 0, files: 0 };
      continue;
    }
    const largest = cyclic.reduce((a, b) => (b.length > a.length ? b : a));
    measured[root] = {
      sccs: cyclic.length,
      files: cyclic.reduce((sum, component) => sum + component.length, 0),
      largest: largest.map((file) => posix(path.relative(path.join(cwd, root), file))).sort().slice(0, 5),
    };
  }
  return measured;
}

async function readBaseline(cwd) {
  try {
    return JSON.parse(await fs.readFile(path.join(cwd, IMPORT_CYCLE_BASELINE), "utf8"));
  } catch {
    return { version: 1, roots: {} };
  }
}

export async function updateImportCycleBaseline(cwd) {
  const measured = await measureImportCycles(cwd);
  const roots = Object.fromEntries(
    Object.entries(measured).map(([root, value]) => [root, { sccs: value.sccs, files: value.files }]),
  );
  await fs.mkdir(path.dirname(path.join(cwd, IMPORT_CYCLE_BASELINE)), { recursive: true });
  await fs.writeFile(path.join(cwd, IMPORT_CYCLE_BASELINE), `${JSON.stringify({ version: 1, roots }, null, 2)}\n`);
  return roots;
}

/** A violation for each root whose cycle counts rose above the baseline (a new root starts at 0). */
export async function importCycleViolations({ cwd, violation }) {
  const baseline = (await readBaseline(cwd)).roots ?? {};
  const violations = [];
  for (const [root, value] of Object.entries(await measureImportCycles(cwd))) {
    const allowed = baseline[root] ?? { sccs: 0, files: 0 };
    // Splitting a group (more groups over fewer files) is progress, so the group count only binds
    // while the file count stays the same.
    if (value.files < allowed.files || (value.files === allowed.files && value.sccs <= allowed.sccs)) continue;
    violations.push(
      violation({
        rule: "import-cycles",
        file: path.join(cwd, root),
        detail: `${value.sccs}/${value.files}`,
        message:
          `${root} has ${value.sccs} import cycle groups over ${value.files} files; the baseline allows ` +
          `${allowed.sccs} over ${allowed.files} (${IMPORT_CYCLE_BASELINE}). Largest group includes: ` +
          `${(value.largest ?? []).join(", ")}`,
        global: true,
      }),
    );
  }
  return violations;
}
