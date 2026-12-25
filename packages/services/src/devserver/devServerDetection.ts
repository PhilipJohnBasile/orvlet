// Dev-server candidate detection (specs/project-environments.md, "Dev servers"). Reads files only.
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  DevServerCandidate,
  DevServerCandidateSource,
  ProjectEnvironmentDefinition,
} from "@orvlet/shared";

const PACKAGE_SCRIPT_NAMES = ["dev", "start", "serve", "preview"] as const;
const MAX_DETECTION_FILE_BYTES = 512 * 1024;

type PackageManager = "pnpm" | "yarn" | "bun" | "npm";

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function readSmallText(path: string): Promise<string | null> {
  try {
    const content = await readFile(path, "utf8");
    return content.length > MAX_DETECTION_FILE_BYTES ? null : content;
  } catch {
    return null;
  }
}

async function detectPackageManager(root: string): Promise<PackageManager> {
  if (await exists(join(root, "pnpm-lock.yaml"))) return "pnpm";
  if (await exists(join(root, "yarn.lock"))) return "yarn";
  if ((await exists(join(root, "bun.lock"))) || (await exists(join(root, "bun.lockb")))) {
    return "bun";
  }
  return "npm";
}

function packageScriptCommand(manager: PackageManager, script: string): string {
  switch (manager) {
    case "yarn":
      return `yarn ${script}`;
    case "pnpm":
      return `pnpm run ${script}`;
    case "bun":
      return `bun run ${script}`;
    default:
      return `npm run ${script}`;
  }
}

interface FrameworkGuess {
  framework: string;
  port: number;
}

/** Infers the framework and its default port from a package.json script and dependencies. */
export function inferPackageScriptFramework(
  scriptName: string,
  scriptBody: string,
  dependencies: ReadonlySet<string>,
): FrameworkGuess | null {
  const body = scriptBody.toLowerCase();
  const has = (name: string) => dependencies.has(name);
  const uses = (tool: string) => new RegExp(`(^|[\\s&;|/])${tool}(\\s|$)`).test(body);
  if (uses("next") || (has("next") && /next/.test(body))) return { framework: "Next.js", port: 3000 };
  if (uses("astro") || (has("astro") && /astro/.test(body))) return { framework: "Astro", port: 4321 };
  if (uses("nuxt") || uses("nuxi")) return { framework: "Nuxt", port: 3000 };
  if (uses("remix") || has("@remix-run/dev")) return { framework: "Remix", port: 3000 };
  if (uses("ng")) return { framework: "Angular", port: 4200 };
  if (uses("gatsby")) return { framework: "Gatsby", port: 8000 };
  if (uses("react-scripts")) return { framework: "Create React App", port: 3000 };
  if (uses("vite") || /vite\s+(dev|serve|preview)/.test(body) || /^vite\b/.test(body)) {
    const isPreview = /vite\s+preview/.test(body) || (scriptName === "preview" && !/vite\s+dev/.test(body));
    if (has("@sveltejs/kit")) return { framework: "SvelteKit", port: isPreview ? 4173 : 5173 };
    return { framework: "Vite", port: isPreview ? 4173 : 5173 };
  }
  return null;
}

async function detectPackageJson(root: string): Promise<DevServerCandidate[]> {
  const content = await readSmallText(join(root, "package.json"));
  if (!content) return [];
  let pkg: { scripts?: unknown; dependencies?: unknown; devDependencies?: unknown };
  try {
    pkg = JSON.parse(content) as typeof pkg;
  } catch {
    return [];
  }
  if (!pkg || typeof pkg !== "object" || !pkg.scripts || typeof pkg.scripts !== "object") return [];
  const scripts = pkg.scripts as Record<string, unknown>;
  const dependencies = new Set<string>([
    ...Object.keys((pkg.dependencies as Record<string, unknown> | undefined) ?? {}),
    ...Object.keys((pkg.devDependencies as Record<string, unknown> | undefined) ?? {}),
  ]);
  const manager = await detectPackageManager(root);
  const candidates: DevServerCandidate[] = [];
  for (const scriptName of PACKAGE_SCRIPT_NAMES) {
    const body = scripts[scriptName];
    if (typeof body !== "string" || !body.trim()) continue;
    const guess = inferPackageScriptFramework(scriptName, body, dependencies);
    candidates.push({
      id: `detected:package-json:${scriptName}`,
      name: `${scriptName} (package.json)`,
      command: packageScriptCommand(manager, scriptName),
      cwd: "",
      source: "package-json",
      ...(guess ? { framework: guess.framework, expectedPort: guess.port } : {}),
    });
  }
  return candidates;
}

/** Parses Procfile lines (`name: command`); `web` is listed first. */
export function parseProcfile(content: string): Array<{ name: string; command: string }> {
  const entries: Array<{ name: string; command: string }> = [];
  for (const line of content.split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_-]+):\s*(.+)$/.exec(line.trim());
    if (match && !line.trim().startsWith("#")) {
      entries.push({ name: match[1]!, command: match[2]!.trim() });
    }
  }
  return entries.sort((a, b) => Number(b.name === "web") - Number(a.name === "web"));
}

async function detectProcfile(root: string): Promise<DevServerCandidate[]> {
  const content = await readSmallText(join(root, "Procfile"));
  if (!content) return [];
  return parseProcfile(content).map((entry) => ({
    id: `detected:procfile:${entry.name}`,
    name: `${entry.name} (Procfile)`,
    command: entry.command,
    cwd: "",
    source: "procfile" as const,
  }));
}

async function pythonCommand(root: string): Promise<string> {
  return (await exists(join(root, ".venv", "bin", "python"))) ? ".venv/bin/python" : "python3";
}

async function detectPython(root: string): Promise<DevServerCandidate[]> {
  const candidates: DevServerCandidate[] = [];
  if (await exists(join(root, "manage.py"))) {
    candidates.push(
      candidate("django", "runserver", "Django", `${await pythonCommand(root)} manage.py runserver`, 8000),
    );
  }
  const requirements = [
    (await readSmallText(join(root, "requirements.txt"))) ?? "",
    (await readSmallText(join(root, "pyproject.toml"))) ?? "",
  ].join("\n");
  const flaskApp = (
    await Promise.all(["app.py", "wsgi.py"].map((file) => readSmallText(join(root, file))))
  ).some((text) => text !== null && /from\s+flask\s+import|import\s+flask/i.test(text));
  if (flaskApp || /^\s*["']?flask\b/im.test(requirements)) {
    candidates.push(
      candidate("flask", "run", "Flask", `${await pythonCommand(root)} -m flask run`, 5000),
    );
  }
  return candidates;
}

async function detectRails(root: string): Promise<DevServerCandidate[]> {
  if (!(await exists(join(root, "bin", "rails")))) return [];
  const gemfile = await readSmallText(join(root, "Gemfile"));
  if (!gemfile || !/gem\s+["']rails["']/.test(gemfile)) return [];
  return [candidate("rails", "server", "Rails", "bin/rails server", 3000)];
}

function candidate(
  source: DevServerCandidateSource,
  name: string,
  framework: string,
  command: string,
  port: number,
): DevServerCandidate {
  return {
    id: `detected:${source}:${name}`,
    name: `${framework} ${name}`,
    command,
    cwd: "",
    source,
    framework,
    expectedPort: port,
  };
}

export function environmentServerCandidates(
  definition: ProjectEnvironmentDefinition | null,
): DevServerCandidate[] {
  return (definition?.servers ?? []).map((server) => ({
    id: `env:${server.id}`,
    name: server.name,
    command: server.command,
    cwd: server.cwd ?? "",
    source: "environment" as const,
    ...(server.port !== undefined ? { expectedPort: server.port } : {}),
    ...(server.url ? { url: server.url } : {}),
  }));
}

/** Lists dev-server candidates: environment servers first, then detected ones. */
export async function detectDevServerCandidates(
  root: string,
  definition: ProjectEnvironmentDefinition | null,
): Promise<DevServerCandidate[]> {
  const detected = await Promise.all([
    detectPackageJson(root),
    detectProcfile(root),
    detectPython(root),
    detectRails(root),
  ]);
  return [...environmentServerCandidates(definition), ...detected.flat()];
}
