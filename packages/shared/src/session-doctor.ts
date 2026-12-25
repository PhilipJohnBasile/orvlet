/**
 * `/doctor` checks and fixes (specs/context-and-doctor.md), shared by the desktop app and the CLI.
 * Pure: each surface supplies its facts through ports, and nothing is sent anywhere.
 */

import type { LocalRuntimeInspection } from "./local-runtime-inspection.js";
import { checkHardware, checkLocalRuntimes, type DoctorHardwareFacts } from "./session-doctor-runtime.js";

export { checkHardware, checkLocalRuntime, engineMemoryBudgetBytes, type DoctorHardwareFacts } from "./session-doctor-runtime.js";

/* ---------------------------------------------------------------- /doctor */

export type DoctorCheckStatus = "ok" | "warn" | "fail" | "info";

export interface DoctorCheck {
  readonly id: string;
  readonly title: string;
  readonly status: DoctorCheckStatus;
  readonly detail: string;
  /** What to do about a warn or fail, in plain English. */
  readonly fix?: string;
}

export interface DoctorReport {
  readonly checkedAt: string;
  readonly durationMs: number;
  readonly checks: readonly DoctorCheck[];
}

export interface DoctorProvider {
  readonly id: string;
  readonly name: string;
  readonly baseUrl?: string;
  /** On this Mac or the local network. */
  readonly local: boolean;
}

export type DoctorProviderProbe =
  | { readonly ok: true; readonly modelCount?: number; readonly note?: string }
  | {
      readonly ok: false;
      readonly reason: "unreachable" | "unauthorized" | "not-found" | "invalid" | "other";
      readonly message: string;
    };

export interface DoctorSandboxFacts {
  readonly enforcement: "seatbelt" | "bubblewrap" | "none";
  readonly platform: string;
  /** Whether the effective policy sandboxes commands. */
  readonly sandboxed: boolean;
  readonly policyLabel: string;
  readonly error?: string;
}

export interface DoctorMcpServerFacts {
  readonly status: string;
  readonly toolCount?: number;
  readonly error?: string;
}

export interface DoctorDiskFacts {
  readonly path: string;
  readonly freeBytes: number;
  readonly totalBytes?: number;
}

/** Facts each surface supplies. A port that is absent reports its check as not available here. */
export interface DoctorPorts {
  readonly platform: string;
  readonly listProviders?: () => Promise<readonly DoctorProvider[]>;
  readonly probeProvider?: (provider: DoctorProvider) => Promise<DoctorProviderProbe>;
  /** The chat default, or null when none is set; `issue` when it is set but unusable. */
  readonly readDefaultModel?: () => Promise<{ readonly label: string; readonly issue?: string } | null>;
  readonly readSandbox?: () => Promise<DoctorSandboxFacts>;
  readonly findExecutable?: (name: string) => Promise<string | undefined>;
  readonly listMcpServers?: () => Promise<Readonly<Record<string, DoctorMcpServerFacts>>>;
  readonly readDisk?: () => Promise<DoctorDiskFacts | undefined>;
  /** Local runtimes: inspects the runtime behind a local provider (GET only, no credential). */
  readonly inspectRuntime?: (provider: DoctorProvider) => Promise<LocalRuntimeInspection | undefined>;
  /** This Mac: hardware facts for local models. */
  readonly readHardware?: () => Promise<DoctorHardwareFacts>;
}

/** Built-in language servers Orvlet looks for (mirrors the agent's table, specs/lsp.md). */
export const DOCTOR_LSP_SERVERS: ReadonlyArray<{
  readonly name: string;
  readonly binaries: readonly string[];
}> = [
  { name: "typescript-language-server", binaries: ["typescript-language-server"] },
  { name: "pyright", binaries: ["basedpyright-langserver", "pyright-langserver"] },
  { name: "rust-analyzer", binaries: ["rust-analyzer"] },
  { name: "gopls", binaries: ["gopls"] },
  { name: "sourcekit-lsp", binaries: ["sourcekit-lsp"] },
  { name: "clangd", binaries: ["clangd"] },
];

const GIB = 1024 ** 3;
const DISK_FAIL_BYTES = 1 * GIB;
const DISK_WARN_BYTES = 5 * GIB;

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatGiB(bytes: number): string {
  return `${(bytes / GIB).toFixed(1)} GB`;
}

async function guard(id: string, title: string, run: () => Promise<DoctorCheck | DoctorCheck[]>): Promise<DoctorCheck[]> {
  try {
    const result = await run();
    return Array.isArray(result) ? result : [result];
  } catch (error) {
    // A check that could not run is reported, never dropped.
    return [{ id, title, status: "fail", detail: `The check could not run: ${describeError(error)}` }];
  }
}

function unavailable(id: string, title: string): DoctorCheck {
  return { id, title, status: "info", detail: "Not available in this client." };
}

async function checkProviders(ports: DoctorPorts): Promise<DoctorCheck[]> {
  const title = "Model providers";
  if (!ports.listProviders || !ports.probeProvider) return [unavailable("providers", title)];
  const probe = ports.probeProvider;
  const providers = await ports.listProviders();
  if (providers.length === 0) {
    return [
      {
        id: "providers",
        title,
        status: "fail",
        detail: "No model provider is set up and enabled.",
        fix: "Open Settings → Models and add a provider (a local runtime such as Ollama or llama.cpp needs no key).",
      },
    ];
  }
  return Promise.all(
    providers.map(async (provider): Promise<DoctorCheck> => {
      const id = `provider:${provider.id}`;
      const providerTitle = `Provider ${provider.name}`;
      const where = provider.baseUrl ? ` at ${provider.baseUrl}` : "";
      let result: DoctorProviderProbe;
      try {
        result = await probe(provider);
      } catch (error) {
        result = { ok: false, reason: "other", message: describeError(error) };
      }
      if (result.ok) {
        const models =
          result.modelCount === undefined
            ? ""
            : ` and lists ${result.modelCount} ${result.modelCount === 1 ? "model" : "models"}`;
        return {
          id,
          title: providerTitle,
          status: "ok",
          detail: `Answers${where}${models}.${result.note ? ` ${result.note}` : ""}`,
        };
      }
      switch (result.reason) {
        case "unauthorized":
          return {
            id,
            title: providerTitle,
            status: "fail",
            detail: `Reachable${where}, but the API key was rejected or is missing.`,
            fix: "Enter a valid API key for this provider in Settings → Models.",
          };
        case "unreachable":
          return {
            id,
            title: providerTitle,
            status: "fail",
            detail: `No answer${where}: ${result.message}`,
            fix: provider.local
              ? "Start the local model server (see Settings → Local models), then run /doctor again."
              : "Check the base URL, your network and any proxy settings.",
          };
        case "not-found":
          return {
            id,
            title: providerTitle,
            status: "warn",
            detail: `Reachable${where}, but it does not list models: ${result.message}`,
            fix: "Check that the base URL ends with the API version path (for example /v1).",
          };
        default:
          return {
            id,
            title: providerTitle,
            status: "fail",
            detail: `Check failed${where}: ${result.message}`,
            fix: "Open the provider in Settings → Models and use Fetch models to see the full error.",
          };
      }
    }),
  );
}

async function checkDefaultModel(ports: DoctorPorts): Promise<DoctorCheck> {
  const title = "Default model";
  if (!ports.readDefaultModel) return unavailable("default-model", title);
  const model = await ports.readDefaultModel();
  if (!model) {
    return {
      id: "default-model",
      title,
      status: "fail",
      detail: "No default model is set, so new tasks start without a model.",
      fix: "Pick a model in the composer or set one in Settings → Models.",
    };
  }
  if (model.issue) {
    return {
      id: "default-model",
      title,
      status: "warn",
      detail: `${model.label} is the default, but it cannot be used: ${model.issue}.`,
      fix: "Choose another default model in Settings → Models.",
    };
  }
  return { id: "default-model", title, status: "ok", detail: `${model.label}.` };
}

async function checkSandbox(ports: DoctorPorts): Promise<DoctorCheck> {
  const title = "Command sandbox";
  if (!ports.readSandbox) return unavailable("sandbox", title);
  const facts = await ports.readSandbox();
  if (facts.error) {
    return {
      id: "sandbox",
      title,
      status: "warn",
      detail: `The sandbox settings file cannot be used, so commands run without a sandbox: ${facts.error}`,
      fix: "Fix or reset the sandbox settings in Settings → Command sandbox.",
    };
  }
  if (facts.enforcement === "none") {
    return {
      id: "sandbox",
      title,
      status: "warn",
      detail: `Commands cannot be sandboxed on this system (${facts.platform}).`,
      fix:
        facts.platform === "linux"
          ? "Install bubblewrap (the `bwrap` command) to sandbox commands."
          : "Sandboxing is available on macOS and on Linux with bubblewrap.",
    };
  }
  const engine = facts.enforcement === "seatbelt" ? "macOS Seatbelt" : "bubblewrap";
  if (!facts.sandboxed) {
    return {
      id: "sandbox",
      title,
      status: "info",
      detail: `Available (${engine}); commands currently run without it (${facts.policyLabel}).`,
      fix: "Turn the sandbox on in Settings → Command sandbox if you want commands confined.",
    };
  }
  return { id: "sandbox", title, status: "ok", detail: `${facts.policyLabel} (${engine}).` };
}

async function checkTools(ports: DoctorPorts): Promise<DoctorCheck[]> {
  if (!ports.findExecutable) {
    return [unavailable("git", "Git"), unavailable("gh", "GitHub CLI")];
  }
  const [git, gh] = await Promise.all([ports.findExecutable("git"), ports.findExecutable("gh")]);
  return [
    git
      ? { id: "git", title: "Git", status: "ok", detail: `Found at ${git}.` }
      : {
          id: "git",
          title: "Git",
          status: "fail",
          detail: "git was not found on PATH; checkpoints, diffs and worktrees need it.",
          fix:
            ports.platform === "darwin"
              ? "Run `xcode-select --install` or install Git from git-scm.com."
              : "Install Git with your package manager.",
        },
    gh
      ? { id: "gh", title: "GitHub CLI", status: "ok", detail: `Found at ${gh}.` }
      : {
          id: "gh",
          title: "GitHub CLI",
          status: "warn",
          detail: "gh was not found on PATH; pull request features need it.",
          fix:
            ports.platform === "darwin"
              ? "Install it with `brew install gh`, then run `gh auth login`."
              : "Install gh from cli.github.com, then run `gh auth login`.",
        },
  ];
}

async function checkLanguageServers(ports: DoctorPorts): Promise<DoctorCheck> {
  const title = "Language servers";
  const find = ports.findExecutable;
  if (!find) return unavailable("lsp", title);
  const found: string[] = [];
  for (const server of DOCTOR_LSP_SERVERS) {
    for (const binary of server.binaries) {
      if (await find(binary)) {
        found.push(server.name);
        break;
      }
    }
  }
  if (found.length === 0) {
    return {
      id: "lsp",
      title,
      status: "info",
      detail: "No built-in language server was found; agents work without them but get no compiler diagnostics.",
      fix: "Install the server for your language, for example `npm install -g typescript-language-server typescript`.",
    };
  }
  return { id: "lsp", title, status: "ok", detail: `Found ${found.join(", ")}.` };
}

async function checkMcpServers(ports: DoctorPorts): Promise<DoctorCheck[]> {
  const title = "MCP servers";
  if (!ports.listMcpServers) return [unavailable("mcp", title)];
  const statuses = Object.entries(await ports.listMcpServers());
  if (statuses.length === 0) {
    return [{ id: "mcp", title, status: "ok", detail: "No MCP servers are configured." }];
  }
  return statuses
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, facts]): DoctorCheck => {
      const id = `mcp:${name}`;
      const serverTitle = `MCP ${name}`;
      switch (facts.status) {
        case "connected":
          return {
            id,
            title: serverTitle,
            status: "ok",
            detail: `Connected${facts.toolCount !== undefined ? ` with ${facts.toolCount} tools` : ""}.`,
          };
        case "failed":
          return {
            id,
            title: serverTitle,
            status: "fail",
            detail: `Failed${facts.error ? `: ${facts.error}` : "."}`,
            fix: "Check the server's command and settings in Settings → MCP, then reconnect it.",
          };
        case "untrusted":
          return {
            id,
            title: serverTitle,
            status: "warn",
            detail: "Waiting for you to trust it.",
            fix: "Review and trust the server in Settings → MCP.",
          };
        case "disabled":
          return { id, title: serverTitle, status: "info", detail: "Turned off." };
        default:
          return { id, title: serverTitle, status: "info", detail: `Status: ${facts.status}.` };
      }
    });
}

async function checkDisk(ports: DoctorPorts): Promise<DoctorCheck> {
  const title = "Disk space";
  if (!ports.readDisk) return unavailable("disk", title);
  const disk = await ports.readDisk();
  if (!disk) {
    return { id: "disk", title, status: "info", detail: "The free space of the data folder could not be read." };
  }
  const detail = `${formatGiB(disk.freeBytes)} free${disk.totalBytes ? ` of ${formatGiB(disk.totalBytes)}` : ""} on the volume of ${disk.path}.`;
  if (disk.freeBytes < DISK_FAIL_BYTES) {
    return {
      id: "disk",
      title,
      status: "fail",
      detail,
      fix: "Free up space; tasks, checkpoints and local models need room to write. Settings → Data & storage shows what Orvlet uses.",
    };
  }
  if (disk.freeBytes < DISK_WARN_BYTES) {
    return {
      id: "disk",
      title,
      status: "warn",
      detail,
      fix: "Free up some space soon. Settings → Data & storage shows what Orvlet uses.",
    };
  }
  return { id: "disk", title, status: "ok", detail };
}

/** Runs every check; each one reports its own failure instead of stopping the others. */
export async function runDoctorChecks(
  ports: DoctorPorts,
  options: { now?: () => number } = {},
): Promise<DoctorReport> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const groups = await Promise.all([
    guard("providers", "Model providers", () => checkProviders(ports)),
    guard("default-model", "Default model", () => checkDefaultModel(ports)),
    guard("sandbox", "Command sandbox", () => checkSandbox(ports)),
    guard("git", "Git and GitHub CLI", () => checkTools(ports)),
    guard("lsp", "Language servers", () => checkLanguageServers(ports)),
    guard("mcp", "MCP servers", () => checkMcpServers(ports)),
    guard("disk", "Disk space", () => checkDisk(ports)),
    guard("runtimes", "Local runtimes", () => checkLocalRuntimes(ports)),
    guard("hardware", "This Mac", async () => (ports.readHardware ? checkHardware(await ports.readHardware()) : unavailable("hardware", "This Mac"))),
  ]);
  return {
    checkedAt: new Date(startedAt).toISOString(),
    durationMs: Math.max(0, now() - startedAt),
    checks: groups.flat(),
  };
}
