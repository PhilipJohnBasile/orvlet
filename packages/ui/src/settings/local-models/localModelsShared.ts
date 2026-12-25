/** Shared helpers and runtime start hints for Settings > Local models. */
import { formatModelDisplayName } from "@orvlet/shared";
import { isLocalNetworkHost, isLoopbackProviderBaseUrl } from "@orvlet/provider";
import type { LocalRuntimeManagement, LocalRuntimeStatus } from "@orvlet/services";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";

/** How to start each runtime Orvlet looks for, shown when it is not answering. */
export const RUNTIME_START_HINTS: ReadonlyArray<{
  readonly templateId: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly commands: readonly string[];
  readonly note?: string;
}> = [
  {
    templateId: "ollama",
    name: "Ollama",
    baseUrl: "http://127.0.0.1:11434",
    commands: ["ollama serve", "ollama pull llama3.2"],
    note: "Or open the Ollama app. Models can then be pulled from this page.",
  },
  {
    templateId: "lm-studio",
    name: "LM Studio",
    baseUrl: "http://127.0.0.1:1234",
    commands: ["lms server start"],
    note: "Or turn on the local server in LM Studio's Developer tab.",
  },
  {
    templateId: "llama-cpp",
    name: "llama.cpp",
    baseUrl: "http://127.0.0.1:8080",
    commands: ["llama-server -m model.gguf --jinja -c 32768"],
    note: "--jinja enables tool calling; -c sets the context window it serves.",
  },
  {
    templateId: "llama-cpp",
    name: "MLX LM",
    baseUrl: "http://127.0.0.1:8080",
    commands: ["mlx_lm.server --model mlx-community/Qwen3-4B-4bit"],
  },
  {
    templateId: "mlx-serve",
    name: "mlx-serve",
    baseUrl: "http://127.0.0.1:11234",
    commands: ["mlx-serve serve"],
    note: "Or start the server from the MLX Core menu bar app. Models can then be pulled from this page.",
  },
  {
    templateId: "local-openai-compatible",
    name: "vLLM, oMLX, MTPLX or Rapid-MLX",
    baseUrl: "http://127.0.0.1:8000",
    commands: ["vllm serve <model> --enable-auto-tool-choice"],
  },
  {
    templateId: "osaurus",
    name: "Osaurus or Atomic Chat",
    baseUrl: "http://127.0.0.1:1337",
    commands: ["osaurus serve"],
    note: "Or start the server from the Osaurus menu bar app, or turn on Atomic Chat's local API server.",
  },
  {
    templateId: "rec",
    name: "rec (Recursive Flint)",
    baseUrl: "http://127.0.0.1:11500",
    commands: ["rec serve"],
    note: "rec serves Flint behind a bearer token. Run rec auth token and paste it into the provider yourself; Orvlet never reads it.",
  },
  {
    templateId: "apple-foundation-models",
    name: "Apple Foundation Models",
    baseUrl: "http://127.0.0.1:18090",
    commands: [],
    note: "Orvlet starts this bridge itself on macOS 27 or later with Apple Intelligence turned on.",
  },
];

/* ---------------------------------------------------------------- helpers */

const NO_ACTIONS: LocalRuntimeManagement = {
  pull: false,
  cancelPull: false,
  load: false,
  loadKeepAlive: false,
  unload: false,
  delete: false,
  contextCopy: false,
};

/** The runtime's supported actions; a Host of an earlier build reports only `manageable` (Ollama). */
export function runtimeManagement(runtime: LocalRuntimeStatus): LocalRuntimeManagement {
  if (runtime.management) return runtime.management;
  return runtime.manageable
    ? { ...NO_ACTIONS, pull: true, cancelPull: true, load: true, loadKeepAlive: true, unload: true, delete: true }
    : NO_ACTIONS;
}

/** Only a runtime on this Mac uses this Mac's memory, so only it gets a fit badge. */
export function runsOnThisMac(baseUrl: string): boolean {
  return isLoopbackProviderBaseUrl(baseUrl);
}

/** Only the default local LM Studio server can be managed by the installed lms CLI. */
export function supportsLmStudioCliLoadOptions(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl.trim());
    const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
    const standardPath = url.pathname === "/" || url.pathname === "/v1" || url.pathname === "/v1/";
    return url.protocol === "http:" &&
      loopback &&
      url.port === "1234" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      standardPath;
  } catch {
    return false;
  }
}

export function openProvider(providerId: string) {
  setPendingSettingsSectionIntent("modelProvider", { modelProviderId: providerId });
}

export function isLocalUrl(baseUrl: string | null | undefined): boolean {
  if (!baseUrl) return false;
  try {
    return isLocalNetworkHost(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

/** Same server: host (localhost equals 127.0.0.1), port and path, ignoring a trailing /v1. */
export function sameServer(left: string | null | undefined, right: string | null | undefined): boolean {
  const key = (value: string | null | undefined) => {
    if (!value) return undefined;
    try {
      const url = new URL(value.trim());
      const host = url.hostname === "localhost" || url.hostname === "[::1]" ? "127.0.0.1" : url.hostname;
      const port = url.port || (url.protocol === "https:" ? "443" : "80");
      return `${host}:${port}${url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "")}`;
    } catch {
      return undefined;
    }
  };
  const leftKey = key(left);
  return leftKey !== undefined && leftKey === key(right);
}

/**
 * Preserves a detected multi-port candidate's tier/variant name (e.g. "Kapitsa (Fast)",
 * "Wisp FIM (Ripple)") when its endpoint differs from the template's default base URL, while
 * leaving default single-port runtimes on their localized template name.
 */
export function detectedRuntimeProviderName(
  runtime: { readonly name: string; readonly baseUrl: string; readonly templateId: string },
  templateBaseUrl: string | null | undefined,
): string | undefined {
  const trimmed = runtime.name.trim();
  if (!trimmed || runtime.templateId === "apple-foundation-models") return undefined;
  if (sameServer(templateBaseUrl, runtime.baseUrl)) return undefined;
  // Never turn ambiguous multi-runtime port descriptions ("A, B or C") into a saved provider name.
  if (/\bor\b/u.test(trimmed)) return undefined;
  return trimmed;
}

/** Stable, testid-safe endpoint suffix (port, plus host/path when non-loopback) for multi-port candidates. */
export function runtimeEndpointTestIdSuffix(baseUrl: string): string {
  try {
    const url = new URL(baseUrl.trim());
    const port = url.port || (url.protocol === "https:" ? "443" : "80");
    const isLoopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
    const hostPart = isLoopback ? "" : `${url.hostname.replace(/[^a-zA-Z0-9]+/gu, "-").replace(/^-|-$/gu, "")}-`;
    const pathPart = url.pathname.replace(/\/+$/u, "").replace(/\/v1$/u, "").replace(/[^a-zA-Z0-9]+/gu, "-").replace(/^-|-$/gu, "");
    return `${hostPart}${port}${pathPart ? `-${pathPart}` : ""}`;
  } catch {
    return baseUrl.replace(/[^a-zA-Z0-9]+/gu, "-").replace(/^-|-$/gu, "") || "alt";
  }
}

/** Keeps the clean base testId when unique, and appends an endpoint suffix when siblings share it. */
export function disambiguatedRuntimeTestId(base: string, duplicate: boolean, baseUrl: string): string {
  return duplicate ? `${base}-${runtimeEndpointTestIdSuffix(baseUrl)}` : base;
}

export function shortModelName(modelId: string): string {
  // llama.cpp reports the GGUF path it was started with.
  return formatModelDisplayName(modelId);
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export function describeExpiry(expiresAt: string): string {
  const time = Date.parse(expiresAt);
  if (!Number.isFinite(time)) return "";
  const minutes = Math.round((time - Date.now()) / 60_000);
  // Ollama reports a far-future time for keep_alive -1.
  if (minutes > 60 * 24 * 365) return "Stays loaded until unloaded";
  if (minutes <= 0) return "Unloading soon";
  if (minutes < 60) return `Unloads in ${minutes} min`;
  return `Unloads in ${Math.round(minutes / 60)} h`;
}

export function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
}
