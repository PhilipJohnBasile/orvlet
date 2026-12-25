/** Pinned Rapid-MLX source uses the same private sealed Python installation protocol as oMLX. */
import { join } from "node:path";
import type { ManagedEngineRevision } from "@orvlet/shared/managed-engine-installs";
import type { ManagedEngineTools, PlannedStep } from "./managedEngineBuildPlan.js";

export function rapidSteps(_revision: ManagedEngineRevision, root: string, tools: ManagedEngineTools): PlannedStep[] {
  const python = join(root, "venv", "bin", "python");
  return [
    { label: "Check Python 3.12–3.13", argv: [tools.python3 ?? "python3", "-I", "-c", "import sys; assert (3,12) <= sys.version_info[:2] < (3,14), 'Rapid-MLX requires Python 3.12 through 3.13'; print(sys.version)"], cwd: root, network: false },
    { label: "Create private Python environment", argv: [tools.python3 ?? "python3", "-I", "-m", "venv", "--copies", join(root, "venv")], cwd: root, network: false },
    { label: "Install pinned Rapid-MLX source and base dependencies from PyPI", argv: [python, "-I", "-B", "-m", "pip", "install", "--disable-pip-version-check", "--no-input", "--no-compile", "--index-url", "https://pypi.org/simple", "--report", join(root, "pip-report.json"), join(root, "src")], cwd: root, network: true },
    { label: "Check Rapid-MLX package version and CLI import", argv: [python, "-I", "-B", "-c", "import rapid_mlx.cli; from importlib.metadata import version; print(version('rapid-mlx'))"], cwd: root, network: false, check: "rapid-version" },
    { label: "Retain Python license", argv: [python, "-I", "-B", "-c", "import pathlib,sysconfig,shutil; shutil.copyfile(pathlib.Path(sysconfig.get_path('stdlib'))/'LICENSE.txt', 'PYTHON-LICENSE.txt')"], cwd: root, network: false },
  ];
}
