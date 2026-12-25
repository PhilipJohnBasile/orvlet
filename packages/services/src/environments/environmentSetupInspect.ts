// Repository inspection for the environment setup assistant (specs/environment-setup-assistant.md).
// Read-only: looks at manifest and lock files in the project folder and proposes install and test
// commands for the package managers it finds. Nothing runs here.
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { EnvironmentSetupDetection } from "@orvlet/shared";

const NO_TEST_PLACEHOLDER = /no test specified/iu;

async function names(root: string): Promise<Set<string>> {
  try {
    return new Set(await readdir(root));
  } catch {
    return new Set();
  }
}

async function text(root: string, file: string): Promise<string> {
  try {
    return await readFile(join(root, file), "utf8");
  } catch {
    return "";
  }
}

function present(found: Set<string>, ...files: string[]): string[] {
  return files.filter((file) => found.has(file));
}

async function nodeDetection(root: string, found: Set<string>): Promise<EnvironmentSetupDetection | null> {
  if (!found.has("package.json")) return null;
  let manifest: { packageManager?: unknown; scripts?: Record<string, unknown> } = {};
  try {
    manifest = JSON.parse(await text(root, "package.json")) as typeof manifest;
  } catch {
    // An unreadable manifest still gets an install; the test command is left out.
  }
  const evidence = ["package.json"];
  const locks = present(found, "pnpm-lock.yaml", "yarn.lock", "package-lock.json", "npm-shrinkwrap.json", "bun.lock", "bun.lockb");
  const declared = typeof manifest.packageManager === "string" ? /^(pnpm|yarn|npm|bun)@/u.exec(manifest.packageManager)?.[1] : undefined;
  let manager: "pnpm" | "yarn" | "npm" | "bun" = "npm";
  let install = "npm install";
  if (locks.includes("pnpm-lock.yaml")) [manager, install] = ["pnpm", "pnpm install --frozen-lockfile"];
  else if (locks.includes("yarn.lock")) [manager, install] = ["yarn", found.has(".yarnrc.yml") ? "yarn install --immutable" : "yarn install --frozen-lockfile"];
  else if (locks.includes("bun.lock") || locks.includes("bun.lockb")) [manager, install] = ["bun", "bun install --frozen-lockfile"];
  else if (locks.includes("package-lock.json") || locks.includes("npm-shrinkwrap.json")) [manager, install] = ["npm", "npm ci"];
  else if (declared === "pnpm") [manager, install] = ["pnpm", "pnpm install"];
  else if (declared === "yarn") [manager, install] = ["yarn", "yarn install"];
  else if (declared === "bun") [manager, install] = ["bun", "bun install"];
  evidence.push(...locks);
  const testScript = manifest.scripts?.test;
  const hasTest = typeof testScript === "string" && testScript.trim() !== "" && !NO_TEST_PLACEHOLDER.test(testScript);
  if (hasTest) evidence.push("package.json scripts.test");
  return { manager, evidence, install, ...(hasTest ? { test: manager === "bun" ? "bun run test" : `${manager} test` } : {}) };
}

async function pythonDetection(root: string, found: Set<string>): Promise<EnvironmentSetupDetection | null> {
  const locks = present(found, "uv.lock", "poetry.lock", "Pipfile.lock");
  const requirements = present(found, "requirements.txt");
  const project = present(found, "pyproject.toml", "setup.py", "setup.cfg", "Pipfile");
  if (locks.length === 0 && requirements.length === 0 && project.length === 0) return null;
  const sources = await Promise.all([...requirements, ...present(found, "pyproject.toml", "Pipfile")].map((file) => text(root, file)));
  const usesPytest = sources.some((source) => /\bpytest\b/iu.test(source));
  const evidence = [...locks, ...requirements, ...project];
  if (locks.includes("uv.lock")) return { manager: "uv", evidence, install: "uv sync --frozen", ...(usesPytest ? { test: "uv run pytest" } : {}) };
  if (locks.includes("poetry.lock")) return { manager: "Poetry", evidence, install: "poetry install --no-interaction", ...(usesPytest ? { test: "poetry run pytest" } : {}) };
  if (locks.includes("Pipfile.lock")) return { manager: "Pipenv", evidence, install: "pipenv install --deploy --dev", ...(usesPytest ? { test: "pipenv run pytest" } : {}) };
  const install = requirements.length > 0 ? "python3 -m venv .venv && .venv/bin/pip install -r requirements.txt" : "python3 -m venv .venv && .venv/bin/pip install -e .";
  return { manager: "pip", evidence, install, ...(usesPytest ? { test: ".venv/bin/python -m pytest" } : {}) };
}

async function otherDetections(root: string, found: Set<string>): Promise<EnvironmentSetupDetection[]> {
  const detections: EnvironmentSetupDetection[] = [];
  if (found.has("go.mod")) detections.push({ manager: "Go", evidence: present(found, "go.mod", "go.sum"), install: "go mod download", test: "go test ./..." });
  if (found.has("Cargo.toml")) {
    detections.push({ manager: "Cargo", evidence: present(found, "Cargo.toml", "Cargo.lock"), install: found.has("Cargo.lock") ? "cargo fetch --locked" : "cargo fetch", test: "cargo test" });
  }
  if (found.has("Package.swift")) detections.push({ manager: "Swift Package Manager", evidence: present(found, "Package.swift", "Package.resolved"), install: "swift package resolve", test: "swift test" });
  if (found.has("Gemfile")) {
    const test = found.has("spec") ? "bundle exec rspec" : found.has("Rakefile") ? "bundle exec rake test" : undefined;
    detections.push({ manager: "Bundler", evidence: present(found, "Gemfile", "Gemfile.lock"), install: "bundle install", ...(test ? { test } : {}) });
  }
  if (found.has("composer.json")) {
    let hasTest = false;
    try {
      hasTest = typeof (JSON.parse(await text(root, "composer.json")) as { scripts?: Record<string, unknown> }).scripts?.test !== "undefined";
    } catch {
      hasTest = false;
    }
    detections.push({ manager: "Composer", evidence: present(found, "composer.json", "composer.lock"), install: "composer install --no-interaction", ...(hasTest ? { test: "composer test" } : {}) });
  }
  if (found.has("pom.xml")) detections.push({ manager: "Maven", evidence: ["pom.xml"], install: "mvn -q -B dependency:resolve", test: "mvn -q -B test" });
  return detections;
}

/** Install and test commands for every package manager found at the top of the project folder. */
export async function inspectProjectForSetup(root: string): Promise<EnvironmentSetupDetection[]> {
  const found = await names(root);
  const detections: EnvironmentSetupDetection[] = [];
  const node = await nodeDetection(root, found);
  if (node) detections.push(node);
  const python = await pythonDetection(root, found);
  if (python) detections.push(python);
  detections.push(...(await otherDetections(root, found)));
  return detections;
}

/** The `[setup]` script for the detections: stop at the first failing command. */
export function setupScriptFor(detections: readonly EnvironmentSetupDetection[]): string {
  if (detections.length === 0) return "";
  return ["set -e", ...detections.map((detection) => detection.install)].join("\n");
}

export function testCommandFor(detections: readonly EnvironmentSetupDetection[]): string | null {
  const tests = detections.map((detection) => detection.test).filter((test): test is string => Boolean(test));
  return tests.length > 0 ? tests.join(" && ") : null;
}
