import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  materializeOrvletBuiltinProviderConfig,
  NodeOrvletBuiltinProviderConfigSource,
  PERSONAL_PROVIDER_CONFIG_FILE_NAME,
  resolveOrvletBuiltinCachePaths,
  resolveOrvletBuiltinClientPlatform,
  ORVLET_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE_ENV,
  ORVLET_BUILTIN_PROVIDER_CONFIG_FILE_ENV,
  ORVLET_PERSONAL_PROVIDER_CONFIG_FILE_ENV,
} from "@orvlet/provider-node";
import { ORVLET_VERSION } from "@orvlet/shared";
import type { CliEnv } from "./env.js";

export const SEA_ORVLET_BUILTIN_PROVIDER_CONFIG_ASSET_KEY = "orvlet-provider/orvlet-builtin.json";

type SeaProviderConfigAssets = Pick<typeof import("node:sea"), "getAsset" | "isSea">;

interface PrepareCliProviderRuntimeEnvOptions {
  readonly argv: readonly string[];
  readonly env: CliEnv;
  readonly dataBaseDir?: string;
  readonly entrypoint?: string;
  readonly sea?: SeaProviderConfigAssets;
  readonly appVersion?: string;
  readonly platform?: string;
}

/** Used by the core-operation or model-selection CLI entry to locate the Provider Config in the same environment. */
export async function prepareCliProviderRuntimeEnv(
  options: PrepareCliProviderRuntimeEnvOptions,
): Promise<Record<string, string>> {
  if (!requiresProviderRuntime(options.argv)) return {};

  const explicitOrvletBuiltin = options.env[ORVLET_BUILTIN_PROVIDER_CONFIG_FILE_ENV]?.trim();
  const endpointFile = await writeEndpointProviderConfig(options.argv);
  const explicitPersonal = endpointFile ?? options.env[ORVLET_PERSONAL_PROVIDER_CONFIG_FILE_ENV]?.trim();
  const dataBaseDir = options.dataBaseDir ?? options.env.ORVLET_DATA_BASE_DIR?.trim() ?? homedir();
  if (explicitOrvletBuiltin && explicitPersonal) {
    return {
      [ORVLET_BUILTIN_PROVIDER_CONFIG_FILE_ENV]: explicitOrvletBuiltin,
      [ORVLET_PERSONAL_PROVIDER_CONFIG_FILE_ENV]: explicitPersonal,
    };
  }

  const orvletBuiltinFilePath =
    explicitOrvletBuiltin ??
    (await resolveBundledOrvletBuiltinProviderConfig({
      dataBaseDir,
      entrypoint: options.entrypoint ?? process.argv[1],
      sea: options.sea ?? getSeaProviderConfigAssets(),
    }));
  const personalFilePath =
    explicitPersonal ?? join(dataBaseDir, ".orvlet", "v2", PERSONAL_PROVIDER_CONFIG_FILE_NAME);
  const appVersion = options.appVersion ?? ORVLET_VERSION;
  const platform = options.platform ?? resolveOrvletBuiltinClientPlatform();
  const cachePaths = resolveOrvletBuiltinCachePaths({
    environmentConfigRoot: join(dataBaseDir, ".orvlet", "v2"),
    platform,
    appVersion,
  });
  const source = new NodeOrvletBuiltinProviderConfigSource({
    bundledFilePath: orvletBuiltinFilePath,
    activeFilePath: cachePaths.activeFilePath,
    watch: false,
  });
  // The entry point is only for resources and routes; download is held and cancelled by the long-lived prompt/TUI runtime.
  try {
    await source.read();
  } finally {
    source.dispose();
  }

  return {
    [ORVLET_BUILTIN_PROVIDER_CONFIG_FILE_ENV]: cachePaths.activeFilePath,
    [ORVLET_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE_ENV]: orvletBuiltinFilePath,
    [ORVLET_PERSONAL_PROVIDER_CONFIG_FILE_ENV]: personalFilePath,
  };
}

/** Provider id of the one-run endpoint written for `--base-url` (specs/headless-cli.md). */
export const CLI_ENDPOINT_PROVIDER_ID = "cli-endpoint";

function flagValue(argv: readonly string[], name: string): string | undefined {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === name) return argv[index + 1]?.trim() || undefined;
    if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1).trim() || undefined;
  }
  return undefined;
}

/**
 * `--base-url <url> --model <id>`: a headless run against one OpenAI-compatible endpoint without
 * hand-writing a provider file. The file is created (mode 0600) in a fresh temporary folder, holds no
 * credential, and is used for this process only; the user's own provider file is never touched.
 */
async function writeEndpointProviderConfig(argv: readonly string[]): Promise<string | undefined> {
  const baseUrl = flagValue(argv, "--base-url");
  if (baseUrl === undefined) return undefined;
  const rawModel = flagValue(argv, "--model");
  if (rawModel === undefined) throw new Error("--base-url needs --model <model id> to name the model the endpoint serves.");
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`--base-url is not a valid URL: ${baseUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("--base-url must be an http:// or https:// URL.");
  }
  const modelId = rawModel.startsWith(`${CLI_ENDPOINT_PROVIDER_ID}/`)
    ? rawModel.slice(CLI_ENDPOINT_PROVIDER_ID.length + 1)
    : rawModel;
  const directory = await mkdtemp(join(tmpdir(), "orvlet-endpoint-"));
  const file = join(directory, PERSONAL_PROVIDER_CONFIG_FILE_NAME);
  const config = {
    schemaVersion: 1,
    config: {
      providerConfigRules: {
        providerRules: [
          {
            providerId: CLI_ENDPOINT_PROVIDER_ID,
            templateId: "local-openai-compatible",
            providerName: "Command-line endpoint",
            enabled: true,
            config: {
              group: "standard-personal",
              access: { type: "api-key" },
              api: { type: "openai-chat-completions", baseUrl: parsed.toString().replace(/\/$/u, "") },
              personalModelIds: [modelId],
            },
          },
        ],
      },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
      defaultModelSelection: { providerId: CLI_ENDPOINT_PROVIDER_ID, modelId },
    },
  };
  await writeFile(file, JSON.stringify(config), { mode: 0o600 });
  return file;
}

function requiresProviderRuntime(argv: readonly string[]): boolean {
  if (argv.some((arg) => arg === "--help" || arg === "-h" || arg === "--version" || arg === "-v")) {
    return false;
  }
  if (
    argv.some(
      (arg) =>
        arg === "--prompt" ||
        arg.startsWith("--prompt=") ||
        arg === "--target" ||
        arg.startsWith("--target="),
    )
  ) {
    return true;
  }

  const command = argv[0];
  if (command === undefined || command.startsWith("-")) return true;
  return (
    command === "exec" ||
    command === "review" ||
    command === "tui" ||
    command === "app-server" ||
    (command === "service" && argv[1] === "run") ||
    command === "agent-server" ||
    command === "acp" ||
    // `orvlet eval` resolves models and starts headless prompt runs (specs/evaluations.md).
    command === "eval" ||
    // `orvlet improve evaluate` runs the same evaluation engine (specs/reviewed-agent-improvement.md).
    command === "improve" ||
    // `orvlet research code` codes corpus items through the ordinary provider adapter
    // (specs/qualitative-research-coding.md).
    command === "research" ||
    // `orvlet security scan --review` asks the user's model (specs/security-gate.md).
    command === "security" ||
    // The domain workspaces' model steps (health ask, filings research, legal draft, analytics ask).
    command === "health" ||
    command === "filings" ||
    command === "legal" ||
    command === "analytics"
  );
}

async function resolveBundledOrvletBuiltinProviderConfig(input: {
  readonly dataBaseDir: string;
  readonly entrypoint: string | undefined;
  readonly sea: SeaProviderConfigAssets | undefined;
}): Promise<string> {
  if (input.sea?.isSea()) {
    const content = input.sea.getAsset(SEA_ORVLET_BUILTIN_PROVIDER_CONFIG_ASSET_KEY, "utf8");
    return materializeOrvletBuiltinProviderConfig({
      environmentConfigRoot: join(input.dataBaseDir, ".orvlet", "v2"),
      content,
    });
  }

  const entrypoint = input.entrypoint?.trim();
  if (!entrypoint) throw new Error("not positioned CLI Orvlet Built-in Provider Config: Lack of entrance");
  // The bin may be a symlink, so package configuration must be resolved relative to the real entry location.
  const entryDirectory = dirname(realpathSync(resolve(entrypoint)));
  const candidates = [
    join(entryDirectory, "provider", "orvlet-builtin.json"),
    resolve(entryDirectory, "../config/provider/orvlet-builtin.json"),
    resolve(entryDirectory, "../../../../../config/provider/orvlet-builtin.json"),
  ];
  const candidate = candidates.find((filePath) => existsSync(filePath));
  if (candidate) return candidate;
  throw new Error(`not positioned CLI Orvlet Built-in Provider Config: ${candidates.join(", ")}`);
}

function getSeaProviderConfigAssets(): SeaProviderConfigAssets | undefined {
  const getBuiltinModule = process.getBuiltinModule as
    | ((id: "node:sea") => typeof import("node:sea"))
    | undefined;
  return getBuiltinModule?.("node:sea");
}
