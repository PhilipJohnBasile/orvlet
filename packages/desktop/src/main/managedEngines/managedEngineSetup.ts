import { release } from "node:os";
/**
 * What an Install or Update would do (specs/managed-engine-installs-row-1631.md): the build
 * tools found on this Mac, the exact commands, the disk check and the user's own installs that
 * stay untouched. Local reads only; nothing here uses the network or opens an installer.
 */
import { managedEngineCompatibility } from "@orvlet/shared/managed-engine-installs";
import { dirname, join } from "node:path";
import type {
  ManagedEngineInstallPreview,
  ManagedEngineRecipe,
  ManagedEngineRecord,
  ManagedEngineRevision,
  ManagedEngineTool,
} from "@orvlet/shared/managed-engine-installs";
import { findAllExecutables, findExecutable, planManagedEngineSteps, type IsExecutable, type ManagedEngineTools } from "./managedEngineInstaller.js";

/** Free space required on top of a recipe's estimate before a fetch starts. */
export const DISK_HEADROOM_BYTES = 2 * 1024 ** 3;

export async function resolveManagedEngineTools(
  recipe: ManagedEngineRecipe,
  environment: NodeJS.ProcessEnv,
  isExecutable: IsExecutable,
  developerDir: string | undefined,
): Promise<ManagedEngineTools> {
  // Without a developer folder, /usr/bin's git and python3 are shims that open an installer.
  const skipSystemShims = developerDir === undefined;
  const systemBin = developerDir ? ["/usr/bin"] : [];
  const tools: { -readonly [K in keyof ManagedEngineTools]: ManagedEngineTools[K] } = {};
  const git = await findExecutable("git", environment, isExecutable, systemBin, { skipSystemShims });
  if (git) tools.git = git;
  if (developerDir) {
    tools.developerDir = developerDir;
    for (const candidate of [
      join(developerDir, "usr", "bin", "clang++"),
      join(developerDir, "Toolchains", "XcodeDefault.xctoolchain", "usr", "bin", "clang++"),
    ]) {
      if (await isExecutable(candidate)) {
        tools.compiler = candidate;
        break;
      }
    }
  }
  if (recipe.buildKind === "cmake-llama-server") {
    const cmake = await findExecutable("cmake", environment, isExecutable, ["/Applications/CMake.app/Contents/bin"], { skipSystemShims: true });
    if (cmake) tools.cmake = cmake;
  } else if (recipe.buildKind === "go-ollama") {
    const go = await findExecutable("go", environment, isExecutable);
    if (go) tools.go = go;
  } else if (recipe.buildKind !== "release-mlx-serve") {
    let python3: string | undefined;
    for (const name of (recipe.buildKind === "python-vllm-metal" || (recipe.buildKind === "python-sglang" || recipe.buildKind === "python-mlx-lm") || recipe.buildKind === "python-venv") ? ["python3.12"] : recipe.buildKind === "python-rapid" ? ["python3.13", "python3.12", "python3"] : (recipe.buildKind === "python-omlx" || recipe.buildKind === "python-mtplx" || recipe.buildKind === "release-mistralrs") ? ["python3.13", "python3.12", "python3.11", "python3"] : ["python3"]) {
      python3 = await findExecutable(name, environment, isExecutable, systemBin, { skipSystemShims });
      if (python3) break;
    }
    if (python3) tools.python3 = python3;
  }
  return tools;
}

export function managedEngineToolList(recipe: ManagedEngineRecipe, tools: ManagedEngineTools): ManagedEngineTool[] {
  const entry = (name: string, path: string | undefined, problem: string): ManagedEngineTool => (path ? { name, path } : { name, problem });
  if (recipe.buildKind === "release-llmster") return [entry("Python 3", tools.python3, "An existing Python 3 interpreter is required for bounded standard archive extraction.")];
  const list = [entry("git", tools.git, "git was not found. Install Xcode or the Command Line Tools (xcode-select --install).")];
  if (recipe.buildKind === "cmake-llama-server") {
    list.push(entry("C++ compiler", tools.compiler, "No C++ compiler was found. Install Xcode or the Command Line Tools (xcode-select --install)."));
    list.push(entry("cmake", tools.cmake, "cmake was not found. Install it (for example brew install cmake), then try again."));
  } else if (recipe.buildKind === "go-ollama") {
    list.push(entry("C++ compiler", tools.compiler, "Ollama requires Xcode or the Command Line Tools for CGO."));
    list.push(entry("Go", tools.go, "Go 1.24 or later was not found. Install Go explicitly, then preview again."));
  } else if (recipe.buildKind === "python-vllm-metal" || (recipe.buildKind === "python-sglang" || recipe.buildKind === "python-mlx-lm") || recipe.buildKind === "python-venv") {
    list.push(entry("Python 3.12", tools.python3, recipe.buildKind === "python-venv" ? "Existing Python 3.12 is required for a private copied ComfyUI environment." : (recipe.buildKind === "python-sglang" || recipe.buildKind === "python-mlx-lm") ? "Existing Python 3.12 is required by the reviewed Apple source recipe." : "Existing Python 3.12 is required by the reviewed wheels."));
  } else if (recipe.buildKind === "python-rapid") {
    list.push(entry("Python 3.12–3.13", tools.python3, "Python 3.12 through 3.13 is required; install a compatible interpreter explicitly."));
  } else if (recipe.buildKind === "python-omlx" || recipe.buildKind === "python-mtplx" || recipe.buildKind === "release-mistralrs") {
    list.push(entry("Python 3.11–3.13", tools.python3, "Python 3.11 through 3.13 is required; install a compatible interpreter explicitly."));
  } else if (recipe.buildKind !== "release-mlx-serve") {
    list.push(entry("python3", tools.python3, "python3 3.10 or later was not found."));
  }
  return list;
}

export function formatGiB(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

export async function buildManagedEnginePreview(options: {
  readonly recipe: ManagedEngineRecipe;
  readonly revision: ManagedEngineRevision;
  readonly record: ManagedEngineRecord | undefined;
  readonly damaged: boolean;
  readonly damagedReason?: string;
  readonly buildDirectory: string;
  readonly engineRoot: string;
  readonly tools: ManagedEngineTools;
  readonly environment: NodeJS.ProcessEnv;
  readonly isExecutable: IsExecutable;
  readonly freeBytes: number | undefined;
  readonly offline: boolean;
  readonly sourceUrl?: string;
}): Promise<ManagedEngineInstallPreview> {
  const { recipe, revision, record, tools, freeBytes: free } = options;
  const kind: ManagedEngineInstallPreview["kind"] =
    record?.previous?.revision === revision.commit ? "swap" : record?.current ? "update" : "install";
  const steps = kind === "swap" ? [] : planManagedEngineSteps(recipe, revision, options.buildDirectory, tools, options.sourceUrl);
  const toolList = managedEngineToolList(recipe, tools);
  const compatibility = managedEngineCompatibility(recipe, process.platform, process.arch, release());
  const blockers: string[] = compatibility.state === "unsupported" ? [compatibility.reason] : [];
  if (kind === "swap" && (record?.previous?.artifact?.url !== revision.artifact?.url || record?.previous?.artifact?.sha256 !== revision.artifact?.sha256 || record?.previous?.artifact?.sha512 !== revision.artifact?.sha512)) {
    blockers.push("The kept build came from a different artifact. Its bytes and receipt were preserved; use rollback or install a distinct release.");
  }
  if (record?.current?.revision === revision.commit) blockers.push("This revision is already installed.");
  if (record?.removalPending) blockers.push("Finish the incomplete removal before installing this engine.");
  if (options.damaged) blockers.push(options.damagedReason ?? "The install record could not be read; fix or remove it first.");
  if (kind !== "swap") {
    for (const tool of toolList) if (tool.problem) blockers.push(tool.problem);
    if (options.offline) blockers.push("Work offline is on. Turn it off to fetch the source.");
    const needed = recipe.diskEstimateBytes + DISK_HEADROOM_BYTES;
    if (free !== undefined && free < needed) blockers.push(`Not enough free disk space: ${formatGiB(free)} free, ${formatGiB(needed)} needed.`);
  }
  const untouchedInstalls =
    recipe.buildKind !== "python-venv" ? await findAllExecutables(recipe.engine === "ollama" ? "ollama" : recipe.engine === "omlx" ? "omlx" : recipe.engine === "rapid-mlx" ? "rapid-mlx" : recipe.engine === "mtplx" ? "mtplx" : recipe.engine === "vllm-metal" ? "vllm" : recipe.engine === "mlx-lm" ? "mlx_lm.server" : recipe.engine === "sglang" ? "sglang" : recipe.engine === "mistralrs" ? "mistralrs" : recipe.engine === "mlx-serve" ? "mlx-serve" : "llama-server", options.environment, options.isExecutable, options.engineRoot) : [];
  const notes = [
    kind === "swap"
      ? "This build is kept as the previous build, so Orvlet switches to it without fetching or building."
      : recipe.buildKind === "release-llmster" ? `Official full artifact SHA512: ${revision.artifact?.sha512}. Private bootstrap retains the original full distribution, bundled Nomic weights, notices and HOME on update/removal. No Git source revision is claimed.` : `Orvlet fetches only commit ${revision.commit} from ${recipe.sourceUrl} and refuses the install if the fetched commit differs.`,
    "Managed code and retained private data stay in the engine folder, and Orvlet keeps the build it replaces so you can roll back.",
  ];
  if (recipe.buildKind === "cmake-llama-server" && kind !== "swap") {
    notes.push("The build also downloads llama-server's prebuilt web UI (about 2 MB) from llama.cpp's Hugging Face bucket ggml-org/llama-ui and checks it against its published SHA-256.");
  }
  if (recipe.buildKind === "python-venv" && kind !== "swap") {
    notes.push("Installing ComfyUI's Python packages downloads several gigabytes (including PyTorch) from your pip index.");
  }
  if (recipe.buildKind === "go-ollama") notes.push(
    "Go modules are downloaded from proxy.golang.org and verified by sum.golang.org. Go caches stay in the build folder; no toolchain is downloaded.",
    "Upstream and downloaded dependency license/notice files are retained in the engine folder, including after removal. This is not a full legal audit of dependencies or models.",
    "Models and home data stay outside revision folders and are retained on removal. External Ollama, models and settings are untouched. No model is downloaded.",
  );
  if (recipe.buildKind === "python-omlx") notes.push(
    "Install and Update explicitly authorize source fetches from GitHub and Python dependencies from PyPI and upstream Git pins. Dependency ranges are resolved at installation; the pip report is retained.",
    "Uses an existing Python 3.11–3.13 interpreter, a private venv and plain upstream Python kernels. No global packages, custom kernels, optional extras or models are installed.",
    "Headless loopback server only. Model inference, audio, distributed execution and custom kernels are unqualified. Models, settings, cache, home and notices are retained on removal; external installs remain untouched.",
  );
  if (recipe.engine === "rapid-mlx") notes.push("Rapid-MLX requires Python 3.12–3.13. Its full base dependencies are resolved from PyPI/files.pythonhosted.org; models are never downloaded. An installed local library model directory is required. Runtime outbound network and writes outside the private engine folder are sandboxed.");
  if (recipe.engine === "mistralrs") notes.push("Downloads the official SHA-256 verified native Metal binary and pinned source. Existing Python 3.11–3.13 collects checksum-verified crates.io, pinned GitHub dependency and Rust source license evidence, without compilation. Missing license evidence refuses installation. No models downloaded; existing local library GGUF is read in place. Private home/cache, loopback, agent permissions deny, no UI/MCP, outbound/model-write sandbox. Notices/settings/logs survive removal.");
  if (recipe.engine === "mlx-serve") notes.push(`Installs the official native Zig CLI release bundle from GitHub after this confirmation. SHA-256: ${revision.artifact?.sha256 ?? "unavailable"}. No local Zig/Xcode build, Python, global packages or model downloads. Bundled libraries and all supplied license/dependency notices are retained. Runtime uses one installed local model, private home/log/cache, loopback only, no plugins or LAN discovery; network and model writes are sandboxed.`);
  if (recipe.engine === "vllm-metal") notes.push("Downloads the reviewed vLLM CPU core and Metal plugin wheels from GitHub, dependencies from PyPI/files.pythonhosted.org and plugin-pinned Torch nightlies from download.pytorch.org after confirmation. Private Python 3.12 only; no interpreter or models downloaded. Stable and development builds are explicitly identified. Runtime local model, loopback, offline flags and outbound/model-write sandbox; notices/settings/logs retained.");
  if (recipe.engine === "mlx-lm") notes.push("Downloads the official SHA-256 verified MLX LM wheel, pinned source notices and PyPI dependencies only after confirmation. Private copied Python 3.12; no external upgrades, model downloads or remote code. Reads an existing local library model in the offline/model-write sandbox; data, model selection, settings, logs and notices survive removal. Server health does not qualify token generation.");
  if (recipe.engine === "sglang") notes.push("Installs the reviewed GitHub source using its Apple platform manifest and srt_mps extra; dependencies from PyPI/files.pythonhosted.org only after this confirmation. Private existing Python 3.12, optional Rust/Metal kernel and diffusion builds omitted. Local library model only, no model downloads or remote code. Loopback and offline/outbound/model-write sandbox; private socket paths must fit macOS limits. Models/settings/logs/notices survive removal.");
  if (recipe.engine === "mtplx") notes.push("MTPLX requires existing Python 3.11–3.13. Source and base dependencies come from GitHub and PyPI/files.pythonhosted.org after confirmation. Models are read in place, never downloaded. Target-only AR, 4096-token context, Apple-managed fans and SSD session cache off; MTP performance remains separate qualification.");
  if (recipe.engine !== "lmstudio-llmster" && kind !== "swap") notes.push("If the displayed revision folder already exists, Orvlet preserves it and builds in a new private sibling folder.");
  if (recipe.engine === "lmstudio-llmster" && kind !== "swap") notes.push("Installation creates a fresh private artifact-and-UUID folder below the displayed engine directory. Interrupted attempts remain intact; confirming Install again uses a new folder.");
  if (recipe.license) notes.push(`${recipe.license.id}: ${recipe.license.notice}`);
  if (untouchedInstalls.length > 0) notes.push(`Your own ${recipe.name} installs listed here are not changed, started or stopped.`);
  return {
    engine: recipe.engine,
    name: recipe.name,
    revision,
    sourceUrl: recipe.sourceUrl,
    installPath: recipe.engine === "lmstudio-llmster" ? (kind === "swap" ? record!.previous!.installPath : dirname(options.buildDirectory)) : options.buildDirectory,
    kind,
    steps: steps.map(({ label, argv, network }) => ({ label, argv, network })),
    tools: toolList,
    diskEstimateBytes: recipe.diskEstimateBytes,
    ...(free !== undefined ? { freeBytes: free } : {}),
    untouchedInstalls,
    blockers,
    notes,
    ...(recipe.platforms ? { compatibility } : {}),
    ...(recipe.license ? { license: recipe.license } : {}),
  };
}
