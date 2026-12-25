/** Official distribution in a private environment; no global packages or model acquisition. */
import { join } from "node:path";
import type { ManagedEngineRevision } from "@orvlet/shared/managed-engine-installs";
import type { ManagedEngineTools, PlannedStep } from "./managedEngineBuildPlan.js";

export function mlxLmSteps(revision: ManagedEngineRevision, root: string, tools: ManagedEngineTools): PlannedStep[] {
  if (!revision.artifact || !/^https:\/\/files\.pythonhosted\.org\/packages\/[A-Za-z0-9/_-]+\/mlx_lm-[A-Za-z0-9.+_]+-py3-none-any\.whl$/u.test(revision.artifact.url)
    || !/^[a-f0-9]{64}$/u.test(revision.artifact.sha256 ?? "")) throw new Error("MLX LM requires the official universal wheel and SHA-256.");
  const python = join(root, "venv", "bin", "python");
  return [
    { label: "Check existing Python 3.12", argv: [tools.python3 ?? "python3.12", "-I", "-c", "import sys; assert sys.version_info[:2]==(3,12); print(sys.version)"], cwd: root, network: false },
    { label: "Create private copied Python environment", argv: [tools.python3 ?? "python3.12", "-I", "-m", "venv", "--copies", join(root, "venv")], cwd: root, network: false },
    { label: "Install official SHA-256 verified MLX LM wheel and PyPI dependencies", argv: [python, "-I", "-B", "-m", "pip", "install", "--disable-pip-version-check", "--no-input", "--no-compile", "--index-url", "https://pypi.org/simple", "--report", join(root, "pip-report.json"), `${revision.artifact.url}#sha256=${revision.artifact.sha256}`], cwd: root, network: true },
    { label: "Verify installed MLX LM version and server import", argv: [python, "-I", "-B", "-c", "from importlib.metadata import version; import mlx_lm.server; print(version('mlx-lm'))"], cwd: root, network: false, check: "mlxlm-version" },
    { label: "Retain Python license", argv: [python, "-I", "-B", "-c", "import pathlib,sysconfig,shutil; shutil.copyfile(pathlib.Path(sysconfig.get_path('stdlib'))/'LICENSE.txt','PYTHON-LICENSE.txt')"], cwd: root, network: false },
  ];
}
