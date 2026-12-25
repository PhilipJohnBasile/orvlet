/** Reviewed headless oMLX recipe. No shell installer, global pip changes, extras or model acquisition. */
import { copyFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ManagedEngineRevision } from "@orvlet/shared/managed-engine-installs";
import type { ManagedEngineTools, PlannedStep } from "./managedEngineBuildPlan.js";
import { retainOllamaNotices } from "./managedOllamaNotices.js";
import { sealOmlxTree } from "./managedOmlxTree.js";

export function omlxSteps(revision: ManagedEngineRevision, root: string, tools: ManagedEngineTools): PlannedStep[] {
  const python = join(root, "venv", "bin", "python");
  return [
    { label: "Check Python 3.11–3.13", argv: [tools.python3 ?? "python3", "-I", "-c", "import sys; assert (3,11) <= sys.version_info[:2] < (3,14), 'oMLX requires Python 3.11 through 3.13'; print(sys.version)"], cwd: root, network: false },
    { label: "Create a private Python environment", argv: [tools.python3 ?? "python3", "-I", "-m", "venv", "--copies", join(root, "venv")], cwd: root, network: false },
    { label: "Install oMLX and dependencies from PyPI and pinned upstream Git repositories", argv: [python, "-I", "-B", "-m", "pip", "install", "--disable-pip-version-check", "--no-input", "--no-compile", "--index-url", "https://pypi.org/simple", "--report", join(root, "pip-report.json"), join(root, "src")], cwd: root, network: true },
    { label: "Verify the pinned oMLX package and server import", argv: [python, "-I", "-B", "-c", "import importlib.metadata, omlx.server; print(importlib.metadata.version('omlx'))"], cwd: root, network: false, check: "omlx-version" },
    { label: "Retain Python's license", argv: [python, "-I", "-B", "-c", "import pathlib,sysconfig,shutil; shutil.copyfile(pathlib.Path(sysconfig.get_path('stdlib'))/'LICENSE.txt', 'PYTHON-LICENSE.txt')"], cwd: root, network: false },
    { label: "Verify installed oMLX version", argv: [python, "-I", "-B", "-c", "from importlib.metadata import version; print(version('omlx'))"], cwd: root, network: false, check: "omlx-version" },
  ];
}

export async function omlxBuildEnvironment(root: string): Promise<NodeJS.ProcessEnv> {
  for (const name of ["home", "tmp", "cache"]) await mkdir(join(root, name), { mode: 0o700 });
  return { HOME: join(root, "home"), TMPDIR: join(root, "tmp"), XDG_CACHE_HOME: join(root, "cache"),
    PIP_CONFIG_FILE: "/dev/null", PIP_INDEX_URL: "https://pypi.org/simple", PIP_EXTRA_INDEX_URL: "", PIP_TRUSTED_HOST: "",
    PIP_NO_CACHE_DIR: "1", PIP_NO_INPUT: "1", PIP_DISABLE_PIP_VERSION_CHECK: "1", OMLX_WITH_CUSTOM_KERNEL: "0", PYTHONDONTWRITEBYTECODE: "1" };
}

export async function finishOmlxBuild(root: string, revision: string): Promise<string> {
  await copyFile(join(root, "PYTHON-LICENSE.txt"), join(root, "src", "PYTHON-LICENSE.txt"));
  await retainOllamaNotices(root, revision, "venv");
  await copyFile(join(root, "src", "LICENSE"), join(root, "LICENSE"));
  for (const name of ["src/.git", "home", "tmp", "cache"]) await rm(join(root, name), { recursive: true, force: true });
  return sealOmlxTree(root);
}
