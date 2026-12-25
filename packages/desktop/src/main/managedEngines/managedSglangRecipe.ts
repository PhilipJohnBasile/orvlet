/** Official alternate-platform source install; no optional Rust/Metal kernel build or model acquisition. */
import { join } from "node:path";
import type { ManagedEngineRevision } from "@orvlet/shared/managed-engine-installs";
import type { ManagedEngineTools, PlannedStep } from "./managedEngineBuildPlan.js";
export function sglangSteps(revision: ManagedEngineRevision, root: string, tools: ManagedEngineTools): PlannedStep[] {
  const python = join(root, "venv", "bin", "python");
  return [
    { label: "Check existing Python 3.12", argv: [tools.python3 ?? "python3.12", "-I", "-c", "import sys; assert sys.version_info[:2]==(3,12); print(sys.version)"], cwd: root, network: false },
    { label: "Create private Python environment", argv: [tools.python3 ?? "python3.12", "-I", "-m", "venv", "--copies", join(root, "venv")], cwd: root, network: false },
    { label: "Record the reviewed release tag for package metadata", argv: [tools.git ?? "git", "-C", join(root, "src"), "tag", "--", revision.tag, revision.commit], cwd: root, network: false },
    { label: "Select upstream Apple platform manifest", argv: [python, "-I", "-B", "-c", "import shutil; shutil.copyfile('src/python/pyproject_other.toml','src/python/pyproject.toml')"], cwd: root, network: false },
    { label: "Install SGLang Apple MLX runtime and dependencies", argv: [python, "-I", "-B", "-m", "pip", "install", "--disable-pip-version-check", "--no-input", "--no-compile", "--index-url", "https://pypi.org/simple", "--report", join(root, "pip-report.json"), `${join(root, "src", "python")}[srt_mps]`], cwd: root, network: true },
    { label: "Verify reviewed package and server import", argv: [python, "-I", "-B", "-c", "from importlib.metadata import version; import sglang.launch_server; print(version('sglang'))"], cwd: root, network: false, check: "sglang-version" },
    { label: "Retain Python license", argv: [python, "-I", "-B", "-c", "import pathlib,sysconfig,shutil; shutil.copyfile(pathlib.Path(sysconfig.get_path('stdlib'))/'LICENSE.txt','PYTHON-LICENSE.txt')"], cwd: root, network: false },
  ];
}
