import { llmsterSteps, buildLlmster } from "./managedLlmsterRecipe.js";
import { mistralSteps, collectMistral, finishMistral } from "./managedMistralRecipe.js";
import { mlxLmSteps } from "./managedMlxLmRecipe.js";
import { sealComfyTree } from "./managedComfyTree.js";
import { sglangSteps } from "./managedSglangRecipe.js";
import { vllmMetalSteps } from "./managedVllmMetalRecipe.js";
import { mlxServeSteps, checkMlxServeDigest, validateMlxServeArchiveListing, collectMlxServe, finishMlxServe } from "./managedMlxServeRecipe.js";
/**
 * Builds one catalog revision of a managed engine into its own folder
 * (specs/managed-engine-installs-row-1631.md): fetch the pinned commit, verify `HEAD` equals the
 * pin, build, verify the result, hash the executable. The folder holds the incomplete marker
 * until the caller records the build; a failure or Cancel removes it. Network steps are disclosed in the preview
 * (source, prebuilt llama.cpp UI, ComfyUI packages or Ollama Go modules) and it runs only when the user pressed Install or Update.
 */
import { constants as fsConstants } from "node:fs";
import { access, chmod, copyFile, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { cpus } from "node:os";
import { delimiter, dirname, join } from "node:path";
import {
  MANAGED_ENGINE_INCOMPLETE_MARKER,
  managedEngineHasMetalDevice,
  parseLlamaListDevices,
  type ManagedEngineBuild,
  type ManagedEngineRecipe,
  type ManagedEngineRevision,
} from "@orvlet/shared/managed-engine-installs";
import { sha256File } from "./managedEngineFileHash.js";
export { sha256File } from "./managedEngineFileHash.js";
import type { ManagedEngineTools, PlannedStep } from "./managedEngineBuildPlan.js";
export type { ManagedEngineTools, PlannedStep } from "./managedEngineBuildPlan.js";
import { mtplxSteps } from "./managedMtplxRecipe.js";
import { rapidSteps } from "./managedRapidRecipe.js";
import { omlxSteps, omlxBuildEnvironment, finishOmlxBuild } from "./managedOmlxRecipe.js";
import { retainOllamaNotices } from "./managedOllamaNotices.js";
import { ManagedEngineCancelled, runOwnedStep, type OutputTail, type SpawnProcess } from "./managedEngineProcess.js";

export type IsExecutable = (path: string) => Promise<boolean>;

export async function defaultIsExecutable(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** Absolute directories of PATH plus the usual Homebrew and /usr/local folders, without duplicates. */
export function searchDirectories(environment: NodeJS.ProcessEnv): string[] {
  const fromPath = (environment.PATH ?? "").split(delimiter).filter((directory) => directory.startsWith("/"));
  return [...new Set([...fromPath, "/opt/homebrew/bin", "/usr/local/bin"])];
}

export async function findExecutable(
  name: string,
  environment: NodeJS.ProcessEnv,
  isExecutable: IsExecutable,
  extra: readonly string[] = [],
  options: { skipSystemShims?: boolean } = {},
): Promise<string | undefined> {
  for (const directory of [...searchDirectories(environment), ...extra]) {
    // /usr/bin/git, /usr/bin/python3 and friends are shims that open the Command Line Tools
    // installer when the tools are missing; they are used only when a developer folder exists.
    if (options.skipSystemShims && directory === "/usr/bin") continue;
    const candidate = join(directory, name);
    if (await isExecutable(candidate)) return candidate;
  }
  return undefined;
}

/** Every executable of this name the user has on this Mac (listed in the preview, never changed). */
export async function findAllExecutables(
  name: string,
  environment: NodeJS.ProcessEnv,
  isExecutable: IsExecutable,
  exclude: string,
): Promise<string[]> {
  const found: string[] = [];
  for (const directory of searchDirectories(environment)) {
    if (directory.startsWith(exclude)) continue;
    const candidate = join(directory, name);
    if (await isExecutable(candidate)) found.push(candidate);
  }
  return found;
}

const GIT_FLAGS = ["-c", "core.hooksPath=/dev/null", "-c", "credential.helper=", "-c", "advice.detachedHead=false"];

/** The exact commands of an install, in order. `sourceUrl` is the recipe's (tests pass a local fixture). */
export function planManagedEngineSteps(
  recipe: ManagedEngineRecipe,
  revision: ManagedEngineRevision,
  buildDirectory: string,
  tools: ManagedEngineTools,
  sourceUrl: string = recipe.sourceUrl,
): PlannedStep[] {
  const git = tools.git ?? "git";
  if (recipe.buildKind === "release-llmster") return llmsterSteps(revision, buildDirectory, tools);
  const src = join(buildDirectory, "src");
  const fetchSteps: PlannedStep[] = [
    { label: "Create an empty repository", argv: [git, "init", "--quiet", "--template=", src], network: false, cwd: buildDirectory },
    {
      label: `Fetch commit ${revision.commit} (${revision.tag})`,
      argv: [git, "-C", src, ...GIT_FLAGS, "fetch", "--depth", "1", "--no-tags", "--quiet", "--", sourceUrl, revision.commit],
      network: true,
      cwd: buildDirectory,
    },
    {
      label: "Check out the fetched commit",
      argv: [git, "-C", src, ...GIT_FLAGS, "checkout", "--quiet", "--detach", "FETCH_HEAD"],
      network: false,
      cwd: buildDirectory,
    },
    {
      label: "Verify the checked-out commit equals the pin",
      argv: [git, "-C", src, "rev-parse", "HEAD"],
      network: false,
      cwd: buildDirectory,
      check: "head-equals-pin",
    },
  ];
  if (recipe.buildKind === "cmake-llama-server") {
    const cmake = tools.cmake ?? "cmake";
    const build = join(buildDirectory, "build");
    const server = join(buildDirectory, "bin", "llama-server");
    return [
      ...fetchSteps,
      {
        label: "Configure the Metal build",
        argv: [
          cmake, "-S", src, "-B", build,
          "-DCMAKE_BUILD_TYPE=Release", "-DGGML_METAL=ON", "-DGGML_METAL_EMBED_LIBRARY=ON",
          "-DBUILD_SHARED_LIBS=OFF", "-DLLAMA_CURL=OFF", "-DLLAMA_BUILD_TESTS=OFF", "-DLLAMA_BUILD_EXAMPLES=OFF",
          // llama-server's web UI comes as a prebuilt archive from upstream's Hugging Face bucket
          // (checked against its SHA-256); npm is never run. Stated in the preview as network use.
          "-DLLAMA_USE_PREBUILT_UI=ON", "-DLLAMA_BUILD_UI=OFF",
        ],
        network: false,
        cwd: buildDirectory,
      },
      {
        label: "Build llama-server (downloads its prebuilt web UI)",
        argv: [cmake, "--build", build, "--config", "Release", "--target", "llama-server", "-j", String(Math.max(1, cpus().length))],
        network: true,
        cwd: buildDirectory,
      },
      { label: "Check the build runs", argv: [server, "--version"], network: false, cwd: buildDirectory, check: "exit-zero" },
      { label: "Check the build lists a Metal device", argv: [server, "--list-devices"], network: false, cwd: buildDirectory, check: "metal-devices" },
    ];
  }
  if (recipe.buildKind === "go-ollama") {
    return [
      { label: "Check Go 1.24 or later (no toolchain download)", argv: [tools.go ?? "go", "version"], network: false, cwd: buildDirectory, check: "go-version" },
      ...fetchSteps,
      {
        label: "Build Ollama (Go modules from proxy.golang.org, verified by sum.golang.org)",
        argv: [tools.go ?? "go", "build", "-p", "2", "-trimpath", "-ldflags", `-X github.com/ollama/ollama/version.Version=${revision.tag.replace(/^v/u, "")} -X github.com/ollama/ollama/server.mode=release`, "-o", join(buildDirectory, "bin", "ollama"), "."],
        network: true,
        cwd: src,
      },
      { label: "Check the Ollama client version", argv: [join(buildDirectory, "bin", "ollama"), "--version"], network: false, cwd: buildDirectory, check: "ollama-version" },
    ];
  }
  if (recipe.buildKind === "release-mistralrs") return [...fetchSteps, ...mistralSteps(revision, buildDirectory, tools)];
  if (recipe.buildKind === "release-mlx-serve") return [...fetchSteps, ...mlxServeSteps(revision, buildDirectory)];
  if (recipe.buildKind === "python-mlx-lm") return [...mlxLmSteps(revision, buildDirectory, tools).slice(0, 1), ...fetchSteps, ...mlxLmSteps(revision, buildDirectory, tools).slice(1)];
  if (recipe.buildKind === "python-sglang") return [...sglangSteps(revision, buildDirectory, tools).slice(0, 1), ...fetchSteps, ...sglangSteps(revision, buildDirectory, tools).slice(1)];
  if (recipe.buildKind === "python-vllm-metal") return [...vllmMetalSteps(revision, buildDirectory, tools).slice(0, 1), ...fetchSteps, ...vllmMetalSteps(revision, buildDirectory, tools).slice(1)];
  if (recipe.buildKind === "python-mtplx") return [...mtplxSteps(revision, buildDirectory, tools).slice(0, 1), ...fetchSteps, ...mtplxSteps(revision, buildDirectory, tools).slice(1)];
  if (recipe.buildKind === "python-rapid") return [...rapidSteps(revision, buildDirectory, tools).slice(0, 1), ...fetchSteps, ...rapidSteps(revision, buildDirectory, tools).slice(1)];
  if (recipe.buildKind === "python-omlx") return [...omlxSteps(revision, buildDirectory, tools).slice(0, 1), ...fetchSteps, ...omlxSteps(revision, buildDirectory, tools).slice(1)];
  const python = tools.python3 ?? "python3";
  const venvPython = join(buildDirectory, "venv", "bin", "python");
  return [
    ...fetchSteps,
    { label: "Create the Python environment", argv: [python, "-m", "venv", "--copies", join(buildDirectory, "venv")], network: false, cwd: buildDirectory },
    {
      label: "Install ComfyUI's Python packages (from your pip index)",
      argv: [venvPython, "-m", "pip", "install", "--disable-pip-version-check", "-r", join(src, "requirements.txt")],
      network: true,
      cwd: buildDirectory,
    },
    { label: "Check PyTorch imports", argv: [venvPython, "-c", "import torch; print(torch.__version__)"], network: false, cwd: buildDirectory, check: "exit-zero" },
  ];
}

/** The executable Start runs for a build in `buildDirectory`. */
export function managedEngineExecutable(recipe: ManagedEngineRecipe, buildDirectory: string): string {
  if (recipe.buildKind === "release-llmster") return join(buildDirectory, "code", "llmster");
  if (recipe.buildKind === "release-mistralrs") return join(buildDirectory, "bin", "mistralrs");
  if (recipe.buildKind === "release-mlx-serve") return join(buildDirectory, "bin", "mlx-serve");
  if (recipe.buildKind === "go-ollama") return join(buildDirectory, "bin", "ollama");
  return recipe.buildKind === "cmake-llama-server"
    ? join(buildDirectory, "bin", "llama-server")
    : join(buildDirectory, "venv", "bin", "python");
}

/** Start arguments after the executable (no shell). */
export function managedEngineStartArguments(
  recipe: ManagedEngineRecipe,
  buildDirectory: string,
  options: { modelPath?: string; projectorPath?: string; host: string; port: number; ctxTokens?: number },
): string[] {
  if (recipe.buildKind === "release-llmster") return []; // Unique public timestamp is added at spawn.
  if (recipe.buildKind === "cmake-llama-server") {
    if (!options.modelPath) throw new Error("Choose a GGUF model file first.");
    return [
      "-m",
      options.modelPath,
      // Row 2457: a vision projector beside the model is served with it.
      ...(options.projectorPath ? ["--mmproj", options.projectorPath] : []),
      "--jinja",
      // Row 2457: the context fitted to this Mac's memory, so llama.cpp never allocates the
      // checkpoint's whole window and fails to start.
      ...(options.ctxTokens ? ["--ctx-size", String(options.ctxTokens)] : []),
      "--host",
      options.host,
      "--port",
      String(options.port),
    ];
  }
  if (recipe.buildKind === "release-mistralrs") {
    if (!options.modelPath) throw new Error("Choose an existing local library GGUF file first.");
    return ["serve", "-m", dirname(options.modelPath), "-f", options.modelPath, "--host", options.host, "--port", String(options.port), "--token-source", "none", "--hf-cache", join(dirname(buildDirectory), "hf"), "--no-ui", "--agent-permission", "deny", "--max-model-len", "4096", "--max-seqs", "1", "--disable-metrics", "--disable-access-log"];
  }
  if (recipe.buildKind === "release-mlx-serve") {
    if (!options.modelPath) throw new Error("Choose an installed local library model folder first.");
    return ["--model", options.modelPath, "--serve", "--host", options.host, "--port", String(options.port), "--ctx-size", "4096", "--no-plugins", "--no-vision", "--no-mtp", "--no-drafter", "--no-pld", "--no-warmup-eager", "--shutdown-persist-secs", "0", "--log-file", join(buildDirectory, "..", "home", "native-server.log")];
  }
  if (recipe.buildKind === "go-ollama") return ["serve"];
  if (recipe.buildKind === "python-mlx-lm") {
    if (!options.modelPath) throw new Error("Choose an installed local library model folder first.");
    return ["-I", "-B", "-m", "mlx_lm.server", "--model", options.modelPath, "--host", options.host, "--port", String(options.port), "--decode-concurrency", "1", "--prompt-concurrency", "1", "--prompt-cache-size", "1", "--max-tokens", "512"];
  }
  if (recipe.buildKind === "python-sglang") {
    if (!options.modelPath) throw new Error("Choose an installed local library model folder first.");
    return ["-I", "-B", "-m", "sglang.launch_server", "--model-path", options.modelPath, "--served-model-name", "orvlet-managed-sglang", "--host", options.host, "--port", String(options.port), "--context-length", "4096", "--mem-fraction-static", "0.1", "--max-running-requests", "1", "--disable-cuda-graph", "--disable-overlap-schedule", "--skip-server-warmup"];
  }
  if (recipe.buildKind === "python-vllm-metal") {
    if (!options.modelPath) throw new Error("Choose an installed local library model folder first.");
    return ["-I", "-B", "-c", "import runpy; from vllm.platforms import current_platform; assert type(current_platform).__module__ == 'vllm_metal.platform' and type(current_platform).__name__ == 'MetalPlatform' and current_platform.is_available(), 'The reviewed Metal platform is not available'; runpy.run_module('vllm.entrypoints.openai.api_server', run_name='__main__', alter_sys=True)", "--model", options.modelPath, "--served-model-name", "orvlet-managed-vllm-metal", "--gpu-memory-utilization", "0.1", "--language-model-only", "--host", options.host, "--port", String(options.port), "--max-model-len", "4096", "--enforce-eager", "--max-num-seqs", "1"];
  }
  if (recipe.buildKind === "python-mtplx") {
    if (!options.modelPath) throw new Error("Choose an installed local library model folder first.");
    return ["-I", "-B", "-m", "mtplx.server.openai", "--model", options.modelPath, "--model-id", "orvlet-managed-mtplx", "--host", options.host, "--port", String(options.port), "--generation-mode", "ar", "--no-load-mtp", "--context-window", "4096", "--fan-mode", "default", "--ssd-session-cache", "off", "--warmup-tokens", "0"];
  }
  if (recipe.buildKind === "python-rapid") {
    if (!options.modelPath) throw new Error("Choose an existing local library model folder first.");
    return ["-I", "-B", "-m", "rapid_mlx.cli", "--no-telemetry", "--disable-version-check", "serve", options.modelPath, "--host", options.host, "--port", String(options.port), "--disable-model-downloads", "--disable-disk-caches", "--context-length", "4096"];
  }
  if (recipe.buildKind === "python-omlx") return ["-I", "-B", "-m", "omlx.cli", "serve", "--headless", "--no-cache", "--no-hf-cache", "--base-path", join(buildDirectory, "..", "data"), "--model-dir", join(buildDirectory, "..", "models"), "--host", options.host, "--port", String(options.port)];
  return ["-B", join(buildDirectory, "src", "main.py"), "--listen", options.host, "--port", String(options.port)];
}

/** Allowlisted variables a build step inherits; nothing of Electron's or Orvlet's own. */
const INHERITED_ENV_KEYS = [
  "HOME", "USER", "LOGNAME", "SHELL", "PATH", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "DEVELOPER_DIR",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR",
] as const;

export function buildStepEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const key of INHERITED_ENV_KEYS) if (environment[key] !== undefined) result[key] = environment[key];
  // The user's pip index settings (PIP_INDEX_URL and friends) apply to ComfyUI's packages.
  for (const [key, value] of Object.entries(environment)) if (key.startsWith("PIP_") && value !== undefined) result[key] = value;
  result.GIT_TERMINAL_PROMPT = "0";
  result.GIT_CONFIG_NOSYSTEM = "1";
  result.GIT_CONFIG_GLOBAL = "/dev/null";
  return result;
}

export interface BuildProgress {
  (step: PlannedStep, index: number, count: number): void;
}

/**
 * Runs the plan in `buildDirectory` (created with the incomplete marker) and returns the build
 * record. Throws a plain English error; the caller removes the folder on any failure.
 */
export async function buildManagedEngine(options: {
  readonly recipe: ManagedEngineRecipe;
  readonly revision: ManagedEngineRevision;
  readonly buildDirectory: string;
  readonly steps: readonly PlannedStep[];
  readonly environment: NodeJS.ProcessEnv;
  readonly tail: OutputTail;
  readonly signal: AbortSignal;
  readonly onStep: BuildProgress;
  readonly spawnProcess?: SpawnProcess;
  readonly now?: () => Date;
}): Promise<ManagedEngineBuild> {
  const { recipe, revision, buildDirectory, steps, tail, signal } = options;
  await mkdir(buildDirectory, { recursive: true, mode: 0o700 });
  await writeFile(join(buildDirectory, MANAGED_ENGINE_INCOMPLETE_MARKER), `${revision.commit}\n`, { mode: 0o600 });
  if (recipe.buildKind === "release-llmster") return buildLlmster(options);
  const env = buildStepEnvironment(options.environment);
  if (recipe.buildKind === "go-ollama") {
    // Isolate every writable Go/Ollama path; never consult a user's service or Go configuration.
    Object.assign(env, {
      GOENV: "off", GOTOOLCHAIN: "local", CGO_ENABLED: "1", GOMAXPROCS: "2", GOFLAGS: "-modcacherw",
      GOPROXY: "https://proxy.golang.org", GOSUMDB: "sum.golang.org", GOPRIVATE: "", GONOSUMDB: "", GONOPROXY: "",
      GOPATH: join(buildDirectory, "go"), GOCACHE: join(buildDirectory, "cache"),
      GOMODCACHE: join(buildDirectory, "go", "pkg", "mod"),
      HOME: join(buildDirectory, "home"), OLLAMA_HOST: "127.0.0.1:0",
    });
    await mkdir(env.HOME!, { recursive: true, mode: 0o700 });
    await mkdir(join(buildDirectory, "bin"), { recursive: true, mode: 0o700 });
  }
  if (recipe.buildKind === "python-venv" || recipe.buildKind === "python-omlx" || (recipe.buildKind === "python-rapid" || recipe.buildKind === "python-vllm-metal" || (recipe.buildKind === "python-sglang" || recipe.buildKind === "python-mlx-lm")) || recipe.buildKind === "python-mtplx") {
    for (const key of Object.keys(env)) if (key.startsWith("PIP_")) delete env[key];
    Object.assign(env, await omlxBuildEnvironment(buildDirectory));
  }
  if (recipe.buildKind === "release-mlx-serve") {
    Object.assign(env, await omlxBuildEnvironment(buildDirectory));
    await mkdir(join(buildDirectory, "payload"));
  }
  if (recipe.buildKind === "release-mistralrs") {
    for (const key of Object.keys(env)) delete env[key];
    Object.assign(env, await omlxBuildEnvironment(buildDirectory), { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });
  }
  env.PIP_RETRIES = "0";
  if (recipe.buildKind === "python-sglang") env.SGLANG_BUILD_RUST_EXTS = "none";
  let devices: string[] = [];
  for (const [index, step] of steps.entries()) {
    if (signal.aborted) throw new ManagedEngineCancelled();
    options.onStep(step, index, steps.length);
    // The binary and the license are copied out of the build tree before it is checked.
    if (recipe.buildKind === "cmake-llama-server" && step.check === "exit-zero") await collectLlamaServer(buildDirectory, recipe);
    if (step.check === "mlxserve-version") await collectMlxServe(buildDirectory);
    const result = await runOwnedStep(step.argv, {
      cwd: step.cwd,
      env,
      tail,
      signal,
      ...(options.spawnProcess ? { spawnProcess: options.spawnProcess } : {}),
    });
    if (result.exit.code !== 0) {
      throw new Error(`${step.label} failed (${result.exit.description}).`);
    }
    if (step.check === "mistral-archive") await collectMistral(buildDirectory, revision);
    if (step.check === "mistral-version" && result.output.trim() !== `mistralrs ${revision.tag.slice(1)}`) throw new Error("mistral.rs did not report the exact reviewed version.");
    if (step.check === "mlxserve-digest") await checkMlxServeDigest(buildDirectory, revision);
    if (step.check === "mlxserve-paths" || step.check === "mlxserve-types") validateMlxServeArchiveListing(result.output, step.check === "mlxserve-types");
    if (step.check === "mlxserve-version" && !result.output.split(/\s+/u).includes(revision.tag.slice(1))) throw new Error("Native mlx-serve did not report its reviewed version.");
    if (step.check === "head-equals-pin") {
      const head = result.output.trim().split(/\s+/u)[0] ?? "";
      if (head !== revision.commit) {
        throw new Error(`The fetched commit ${head || "(none)"} does not equal the pinned commit ${revision.commit}; nothing was installed.`);
      }
    }
    if (step.check === "go-version") {
      const match = /\bgo(\d+)\.(\d+)(?:\.\d+)?\b/u.exec(result.output);
      if (!match || Number(match[1]) < 1 || (Number(match[1]) === 1 && Number(match[2]) < 24)) {
        throw new Error("Ollama requires Go 1.24 or later. Install a compatible Go toolchain explicitly; none was downloaded.");
      }
    }
    if (step.check === "ollama-version" && /(?:ollama|client) version(?: is)?[: ]+([^\s]+)/u.exec(result.output)?.[1] !== revision.tag.replace(/^v/u, "")) {
      throw new Error("The Ollama client did not report the pinned version; nothing was installed.");
    }
    if (step.check === "mlxlm-version" && result.output.trim().split("\n").at(-1) !== revision.tag.replace(/^v/u, "")) throw new Error("MLX LM did not report the official package version.");
    if (step.check === "sglang-version" && result.output.trim().split("\n").at(-1) !== revision.tag.slice(1)) throw new Error("SGLang did not report the reviewed source version.");
    if (step.check === "vllm-version" && !result.output.trim().endsWith(`0.33.0+cpu|${revision.tag.slice(1)}`)) throw new Error("vLLM core/plugin did not report the reviewed paired versions.");
    if (step.check === "mtplx-version" && result.output.trim() !== revision.tag.slice(1)) throw new Error("MTPLX did not report the pinned version.");
    if (step.check === "rapid-version" && result.output.trim() !== revision.tag.slice(1)) throw new Error("Rapid-MLX did not report the pinned version.");
    if (step.check === "omlx-version" && result.output.trim() !== revision.tag.slice(1)) throw new Error("oMLX did not report the pinned version.");
    if (step.check === "metal-devices") {
      devices = parseLlamaListDevices(result.output);
      if (!managedEngineHasMetalDevice(devices)) {
        throw new Error("The build does not list a Metal device, so it is not a Metal build; nothing was installed.");
      }
    }
  }
  if (recipe.buildKind === "go-ollama") {
    await retainOllamaNotices(buildDirectory, revision.commit);
    await copyFile(join(buildDirectory, "src", recipe.licenseFile), join(buildDirectory, recipe.licenseFile));
    for (const folder of ["src", "go", "cache", "home"]) await rm(join(buildDirectory, folder), { recursive: true, force: true });
  } else if (recipe.buildKind === "cmake-llama-server") {
    // Only the binary and the license are kept; the source and build trees are removed.
    await rm(join(buildDirectory, "src"), { recursive: true, force: true });
    await rm(join(buildDirectory, "build"), { recursive: true, force: true });
  } else {
    const copyLicense=copyFile(join(buildDirectory, "src", recipe.licenseFile), join(buildDirectory, recipe.licenseFile));
    if(revision.officialRelease)await copyLicense;
    else await copyLicense.catch(() => undefined);
  }
  const treeSha256 = recipe.buildKind === "release-mistralrs" ? await finishMistral(buildDirectory, revision.commit) : recipe.buildKind === "python-venv" ? await sealComfyTree(buildDirectory, revision.commit) : recipe.buildKind === "release-mlx-serve" ? await finishMlxServe(buildDirectory, revision.commit) : (recipe.buildKind === "python-omlx" || (recipe.buildKind === "python-rapid" || recipe.buildKind === "python-vllm-metal" || (recipe.buildKind === "python-sglang" || recipe.buildKind === "python-mlx-lm")) || recipe.buildKind === "python-mtplx") ? await finishOmlxBuild(buildDirectory, revision.commit) : undefined;
  const executablePath = managedEngineExecutable(recipe, buildDirectory);
  const executableSha256 = await sha256File(executablePath);
  return {
    revision: revision.commit,
    tag: revision.tag,
    ...(revision.officialRelease ? {officialRelease:revision.officialRelease} : {}),
    ...(revision.artifact ? {artifact:revision.artifact} : {}),
    recipeVersion: recipe.recipeVersion,
    installPath: buildDirectory,
    executablePath,
    executableSha256,
    ...(treeSha256 ? { treeSha256 } : {}),
    sourceUrl: recipe.sourceUrl,
    builtAt: (options.now?.() ?? new Date()).toISOString(),
    buildDevices: devices,
  };
}

async function collectLlamaServer(buildDirectory: string, recipe: ManagedEngineRecipe): Promise<void> {
  const built = join(buildDirectory, "build", "bin", "llama-server");
  if (!(await defaultIsExecutable(built))) throw new Error("The build finished without a llama-server executable.");
  await mkdir(join(buildDirectory, "bin"), { recursive: true });
  await copyFile(built, join(buildDirectory, "bin", "llama-server"));
  await chmod(join(buildDirectory, "bin", "llama-server"), 0o755);
  await copyFile(join(buildDirectory, "src", recipe.licenseFile), join(buildDirectory, recipe.licenseFile));
}
