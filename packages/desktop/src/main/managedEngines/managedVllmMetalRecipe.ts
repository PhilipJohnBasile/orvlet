/** Official paired vLLM CPU/plugin wheels; install only through the existing private build owner. */
import { join } from "node:path";
import type { ManagedEngineRevision } from "@orvlet/shared/managed-engine-installs";
import type { ManagedEngineTools, PlannedStep } from "./managedEngineBuildPlan.js";
export function vllmMetalSteps(revision: ManagedEngineRevision, root: string, tools: ManagedEngineTools): PlannedStep[] {
  if (!revision.artifact) throw new Error("The vLLM Metal revision has no reviewed wheel.");
  const python = join(root, "venv", "bin", "python");
  const pip = [python, "-I", "-B", "-m", "pip", "install", "--disable-pip-version-check", "--no-input", "--no-compile", "--index-url", "https://pypi.org/simple"];
  return [
    { label: "Check existing Python 3.12", argv: [tools.python3 ?? "python3.12", "-I", "-c", "import sys; assert sys.version_info[:2]==(3,12); print(sys.version)"], cwd: root, network: false },
    { label: "Create private Python environment", argv: [tools.python3 ?? "python3.12", "-I", "-m", "venv", "--copies", join(root, "venv")], cwd: root, network: false },
    { label: "Install official pinned vLLM CPU core and dependencies", argv: [...pip, "--report", join(root, "core-pip-report.json"), "https://github.com/vllm-project/vllm/releases/download/v0.33.0rc3/vllm-0.33.0%2Bcpu-cp38-abi3-macosx_11_0_arm64.whl#sha256=74840d3eec2ec097de26c331f803e276b5c7eb235709e624cd9b58ee3cc5b5c8"], cwd: root, network: true },
    { label: "Install reviewed Metal wheel and base dependencies", argv: [...pip, "--report", join(root, "pip-report.json"), `${revision.artifact.url}#sha256=${revision.artifact.sha256}`], cwd: root, network: true },
    { label: "Install plugin-declared Torch nightly stack", argv: [...pip, "--report", join(root, "torch-pip-report.json"), "-r", join(root, "src", "vllm_metal", "requirements-torch.txt")], cwd: root, network: true },
    { label: "Verify paired package versions and Metal import", argv: [python, "-I", "-B", "-c", "import vllm_metal; from importlib.metadata import version; print(version('vllm')+'|'+version('vllm-metal'))"], cwd: root, network: false, check: "vllm-version" },
    { label: "Retain Python license", argv: [python, "-I", "-B", "-c", "import pathlib,sysconfig,shutil; shutil.copyfile(pathlib.Path(sysconfig.get_path('stdlib'))/'LICENSE.txt','PYTHON-LICENSE.txt')"], cwd: root, network: false },
  ];
}
