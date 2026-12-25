// Arguments of `orvlet engine up|down|status|ps|ls|load|unload|import|chat|app-bench`
// (specs/persistent-provider-hosts.md, "Engine daemon from the command line" and "CLI parity"). Pure.
import { orvletEngineLoadOptionsSchema } from "@orvlet/shared/orvlet-engine-runtime";
import { engineLoadOptions } from "./load-params.js";

export const ENGINE_DAEMON_COMMANDS = [
  "up",
  "start",
  "down",
  "stop",
  "status",
  "ps",
  "ls",
  "models",
  "load",
  "unload",
  "import",
  "chat",
  "app-bench",
  "ask",
  "classify",
  "score",
  "__keeper",
] as const;

export function isEngineDaemonCommand(name: string | undefined): boolean {
  return (ENGINE_DAEMON_COMMANDS as readonly string[]).includes(name ?? "");
}

export { ENGINE_DAEMON_USAGE } from "./usage.js";

export type ImportMode = "copy" | "hard-link" | "symlink";

export interface Parsed {
  command: string;
  json: boolean;
  refresh: boolean;
  engine?: string;
  idleMinutes?: number;
  model?: string;
  context?: number;
  kvBits?: number;
  draftModel?: string;
  draftTokens?: number;
  parallel?: number;
  flashAttention?: "auto" | "on" | "off";
  prefillChunk?: number;
  adapter?: string;
  keepLoaded?: boolean;
  idleSeconds?: number;
  preset?: string;
  estimateOnly?: boolean;
  path?: string;
  importMode?: ImportMode;
  repository?: string;
  dryRun?: boolean;
  prompt?: string;
  system?: string;
  maxTokens?: number;
  temperature?: number;
  excludeThinkingBlocks?: boolean;
  ttl?: number;
  stats?: boolean;
  promptTokens?: number;
  runs?: number;
  task?: string;
  workload?: string;
  pairs?: boolean;
  cancelAfterDeltas?: number;
  output?: string;
  text?: string;
  question?: string;
  labels?: string[];
  levels?: string[];
  instructions?: string;
}

/** The commands each option belongs to (anything else is refused). */
const OPTION_COMMANDS: Record<string, readonly string[]> = {
  "--refresh": ["ls", "models"],
  "--engine": ["up", "start"],
  "--idle-minutes": ["up", "start"],
  "--context": ["load"],
  "--kv-bits": ["load"],
  "--draft-model": ["load"],
  "--draft-tokens": ["load"],
  "--parallel": ["load"],
  "--flash-attention": ["load"],
  "--prefill-chunk": ["load"],
  "--adapter": ["load"],
  "--keep-loaded": ["load"],
  "--idle-seconds": ["load"],
  "--preset": ["load"],
  "--estimate-only": ["load"],
  "--copy": ["import"],
  "--hard-link": ["import"],
  "--symlink": ["import"],
  "--repository": ["import"],
  "--dry-run": ["import"],
  "-p": ["chat"],
  "--prompt": ["chat"],
  "-s": ["chat"],
  "--system": ["chat"],
  "--max-tokens": ["chat", "app-bench"],
  "--temperature": ["chat"],
  "--thinking-history": ["chat"],
  "--ttl": ["chat"],
  "--stats": ["chat"],
  "--prompt-tokens": ["app-bench"],
  "--runs": ["app-bench"],
  "--task": ["app-bench"],
  "--workload": ["app-bench"],
  "--pairs": ["app-bench"],
  "--cancel-after-deltas": ["app-bench"],
  "--output": ["app-bench"],
  "--text": ["ask", "classify", "score"],
  "--question": ["ask"],
  "--labels": ["classify"],
  "--levels": ["score"],
  "--instructions": ["classify", "score"],
};

const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/u;

export function parseEngineDaemonArgs(argv: readonly string[]): Parsed | { error: string } {
  const [command = "", ...rest] = argv;
  if (!isEngineDaemonCommand(command)) return { error: `Unknown engine command: ${command}` };
  const parsed: Parsed = { command, json: false, refresh: false };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] ?? "";
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    const value = () => {
      if (eq > 0) return arg.slice(eq + 1);
      index += 1;
      return rest[index];
    };
    const integer = (label: string, min: number, max: number): number | { error: string } => {
      const raw = value();
      const number = Number(raw);
      if (!raw || !Number.isInteger(number) || number < min || number > max) {
        return { error: `${label} needs a whole number from ${min} to ${max}.` };
      }
      return number;
    };
    const text = (label: string, max = 2048): string | { error: string } => {
      const raw = value();
      if (raw === undefined || raw.length === 0 || raw.length > max) return { error: `${label} needs a value.` };
      return raw;
    };
    const owners = OPTION_COMMANDS[name];
    if (owners && !owners.includes(command)) {
      return { error: `${name} is an option of ${owners.filter((owner) => owner !== "start" && owner !== "models").join(" and ")}.` };
    }
    switch (name) {
      case "--json":
        parsed.json = true;
        break;
      case "--refresh":
        parsed.refresh = true;
        break;
      case "--engine": {
        const raw = value();
        if (!raw) return { error: "--engine needs a path." };
        parsed.engine = raw;
        break;
      }
      case "--idle-minutes": {
        const result = integer("--idle-minutes", 1, 24 * 60);
        if (typeof result !== "number") return result;
        parsed.idleMinutes = result;
        break;
      }
      case "--context": {
        const result = integer("--context", 256, 4 * 1024 * 1024);
        if (typeof result !== "number") return result;
        parsed.context = result;
        break;
      }
      case "--kv-bits": {
        const raw = value();
        if (raw !== "4" && raw !== "8" && raw !== "16") return { error: "--kv-bits must be 4, 8 or 16." };
        parsed.kvBits = Number(raw);
        break;
      }
      case "--draft-model": {
        const result = text("--draft-model");
        if (typeof result !== "string") return result;
        parsed.draftModel = result;
        break;
      }
      case "--draft-tokens": {
        const result = integer("--draft-tokens", 1, 8);
        if (typeof result !== "number") return result;
        parsed.draftTokens = result;
        break;
      }
      case "--parallel": {
        const result = integer("--parallel", 1, 8);
        if (typeof result !== "number") return result;
        parsed.parallel = result;
        break;
      }
      case "--flash-attention": {
        const raw = value();
        if (raw !== "auto" && raw !== "on" && raw !== "off") return { error: "--flash-attention must be auto, on or off." };
        parsed.flashAttention = raw;
        break;
      }
      case "--prefill-chunk": {
        const result = integer("--prefill-chunk", 32, 2048);
        if (typeof result !== "number") return result;
        if (result % 32 !== 0) return { error: "--prefill-chunk must be a multiple of 32." };
        parsed.prefillChunk = result;
        break;
      }
      case "--adapter": {
        const result = text("--adapter", 64);
        if (typeof result !== "string") return result;
        parsed.adapter = result;
        break;
      }
      case "--keep-loaded":
        parsed.keepLoaded = true;
        break;
      case "--idle-seconds": {
        const result = integer("--idle-seconds", 0, 86_400);
        if (typeof result !== "number") return result;
        parsed.idleSeconds = result;
        break;
      }
      case "--preset": {
        const result = text("--preset", 64);
        if (typeof result !== "string") return result;
        parsed.preset = result;
        break;
      }
      case "--estimate-only":
        parsed.estimateOnly = true;
        break;
      case "--copy":
      case "--hard-link":
      case "--symlink": {
        const mode = name.slice(2) as ImportMode;
        if (parsed.importMode && parsed.importMode !== mode) return { error: "Choose one of --copy, --hard-link and --symlink." };
        parsed.importMode = mode;
        break;
      }
      case "--repository": {
        const result = text("--repository", 193);
        if (typeof result !== "string") return result;
        if (!REPOSITORY.test(result)) return { error: "--repository is OWNER/NAME with letters, digits, '.', '_' and '-'." };
        parsed.repository = result;
        break;
      }
      case "--dry-run":
        parsed.dryRun = true;
        break;
      case "-p":
      case "--prompt": {
        const raw = value();
        if (raw === undefined || raw.length === 0) return { error: "-p needs a prompt." };
        parsed.prompt = raw;
        break;
      }
      case "-s":
      case "--system": {
        const raw = value();
        if (raw === undefined || raw.length === 0) return { error: "-s needs a system prompt." };
        parsed.system = raw;
        break;
      }
      case "--max-tokens": {
        const result = integer("--max-tokens", 1, 32_768);
        if (typeof result !== "number") return result;
        parsed.maxTokens = result;
        break;
      }
      case "--thinking-history": {
        const policy = value();
        if (policy !== "keep" && policy !== "exclude") return { error: "--thinking-history must be keep or exclude." };
        parsed.excludeThinkingBlocks = policy === "exclude";
        break;
      }
      case "--temperature": {
        const raw = value();
        const number = Number(raw);
        if (!raw || !Number.isFinite(number) || number < 0 || number > 2) return { error: "--temperature needs a number from 0 to 2." };
        parsed.temperature = number;
        break;
      }
      case "--ttl": {
        const result = integer("--ttl", 0, 86_400);
        if (typeof result !== "number") return result;
        parsed.ttl = result;
        break;
      }
      case "--stats":
        parsed.stats = true;
        break;
      case "--prompt-tokens": {
        const result = integer("--prompt-tokens", 16, 32_768);
        if (typeof result !== "number") return result;
        parsed.promptTokens = result;
        break;
      }
      case "--runs": {
        const result = integer("--runs", 1, 20);
        if (typeof result !== "number") return result;
        parsed.runs = result;
        break;
      }
      case "--task": {
        const raw = value();
        if (raw !== "summarize" && raw !== "copy") return { error: "--task must be summarize or copy." };
        parsed.task = raw;
        break;
      }
      case "--workload": {
        const result = text("--workload", 128);
        if (typeof result !== "string") return result;
        parsed.workload = result;
        break;
      }
      case "--pairs":
        parsed.pairs = true;
        break;
      case "--cancel-after-deltas": {
        const result = integer("--cancel-after-deltas", 1, 4096);
        if (typeof result !== "number") return result;
        parsed.cancelAfterDeltas = result;
        break;
      }
      case "--output": {
        const result = text("--output", 1024);
        if (typeof result !== "string") return result;
        parsed.output = result;
        break;
      }
      case "--text": {
        const result = text("--text", 48 * 1024);
        if (typeof result !== "string") return result;
        parsed.text = result;
        break;
      }
      case "--question": {
        const result = text("--question", 1000);
        if (typeof result !== "string") return result;
        parsed.question = result;
        break;
      }
      case "--instructions": {
        const result = text("--instructions", 1000);
        if (typeof result !== "string") return result;
        parsed.instructions = result;
        break;
      }
      case "--labels":
      case "--levels": {
        const raw = value();
        const items = (raw ?? "").split(",").map((item) => item.trim()).filter(Boolean);
        if (items.length < 2 || items.length > 26 || new Set(items).size !== items.length || items.some((item) => item.length > 80)) return { error: `${arg} needs 2 to 26 distinct comma-separated names.` };
        if (arg === "--labels") parsed.labels = items;
        else parsed.levels = items;
        break;
      }
      default:
        if (!arg.startsWith("-") && (command === "load" || command === "chat" || command === "app-bench" || command === "ask" || command === "classify" || command === "score") && parsed.model === undefined) {
          parsed.model = arg;
          break;
        }
        if (!arg.startsWith("-") && command === "import" && parsed.path === undefined) {
          parsed.path = arg;
          break;
        }
        return { error: `Unknown option: ${arg}` };
    }
  }
  if (command === "load") {
    if (parsed.preset !== undefined) {
      const settings = [parsed.model, parsed.context, parsed.kvBits, parsed.draftModel, parsed.draftTokens, parsed.parallel,
        parsed.flashAttention, parsed.prefillChunk, parsed.adapter];
      if (settings.some((setting) => setting !== undefined)) {
        return { error: "--preset takes the model and load settings from the preset; add only --keep-loaded or --idle-seconds." };
      }
      if (parsed.estimateOnly) return { error: "--estimate-only needs a model, not --preset." };
    } else if (!parsed.model) return { error: "load needs a model: orvlet engine load <model>" };
    const options = orvletEngineLoadOptionsSchema.safeParse(engineLoadOptions(parsed));
    if (!options.success) return { error: options.error.issues[0]?.message ?? "The load options are invalid." };
    if (parsed.draftTokens !== undefined && !parsed.draftModel) return { error: "--draft-tokens needs --draft-model." };
    if (parsed.estimateOnly && (parsed.keepLoaded || parsed.idleSeconds !== undefined)) {
      return { error: "--estimate-only loads nothing, so --keep-loaded and --idle-seconds do not apply." };
    }
  }
  if (command === "ask" && !parsed.question) return { error: "ask needs a question: orvlet engine ask --text TEXT --question \"Is it urgent?\"" };
  if (command === "classify" && !parsed.labels) return { error: "classify needs labels: orvlet engine classify --text TEXT --labels a,b,c" };
  if (command === "score" && !parsed.levels) return { error: "score needs ordered levels: orvlet engine score --text TEXT --levels low,mid,high" };
  if (command === "import" && !parsed.path) return { error: "import needs a path: orvlet engine import <file.gguf | MLX folder>" };
  return parsed;
}

export { engineLoadOptions, engineLoadParams } from "./load-params.js";
