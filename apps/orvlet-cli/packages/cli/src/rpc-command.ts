// `orvlet rpc` (specs/script-rpc.md): JSON-RPC 2.0 for scripts, sidecars and other agents'
// subprocesses, carried to the running app over the local bridge (a private Unix socket with a
// per-start token, specs/mcp-server-mode.md). Every method is a bridge method with the bridge's
// rules; this command adds no listener and no authority. It never retries and never prints the token.
import { createInterface } from "node:readline";
import { MCP_BRIDGE_MAX_IN_FLIGHT } from "@orvlet/shared/mcp-bridge";
import { resolveMcpBridgeFilePath } from "./mcp-serve/bridge-client.js";
import {
  JSON_RPC_ERRORS,
  MAX_LINE_BYTES,
  RpcError,
  WATCH_DEFAULT_INTERVAL_MS,
  WATCH_DEFAULT_TIMEOUT_MS,
  WATCH_MAX_TIMEOUT_MS,
  WATCH_MIN_INTERVAL_MS,
  createBridgeCaller,
  describeRpcMethods,
  isBridgeMethod,
  requestSchema,
  validateParams,
  watchParamsSchema,
  watchTask,
  type BridgeCaller,
  type RpcFailure,
} from "./rpc-protocol.js";
import { readStdinText } from "./stdin-text.js";

const MAX_WATCHES = 4;
const BUSY_CODE = -32006;

export const RPC_USAGE = [
  "Usage: orvlet rpc stdio [--bridge-file <path>]",
  "       orvlet rpc call <method> [<params-json> | -] [--bridge-file <path>] [--timeout <seconds>]",
  "       orvlet rpc watch <task-id> [--interval <seconds>] [--timeout <seconds>] [--bridge-file <path>]",
  "       orvlet rpc methods [--json]",
  "",
  "Drives the running Orvlet app with JSON-RPC 2.0 over its private local bridge. Needs Settings → MCP →",
  "Use Orvlet from other apps. New tasks and messages are confirmed by you in Orvlet; approvals are",
  "answered only in Orvlet.",
  "",
].join("\n");

export interface RpcCommandContext {
  argv: readonly string[];
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  version: string;
  /** Tests shorten waits. */
  sleep?: (ms: number) => Promise<void>;
}

function parseOptions(argv: readonly string[]): {
  positionals: string[];
  bridgeFile?: string;
  timeoutSeconds?: number;
  intervalSeconds?: number;
  json: boolean;
  help: boolean;
  error?: string;
} {
  const positionals: string[] = [];
  const out: ReturnType<typeof parseOptions> = { positionals, json: false, help: false };
  const numberOption = (name: string, raw: string | undefined): number | undefined => {
    const value = raw === undefined ? Number.NaN : Number(raw);
    if (!Number.isFinite(value) || value <= 0) {
      out.error = `${name} needs a positive number of seconds.`;
      return undefined;
    }
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    const [flag, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const take = () => {
      if (inline !== undefined) return inline;
      index += 1;
      return argv[index];
    };
    if (flag === "--help" || flag === "-h") out.help = true;
    else if (flag === "--json") out.json = true;
    else if (flag === "--bridge-file") {
      const value = take();
      if (!value) out.error = "--bridge-file needs a path.";
      else out.bridgeFile = value;
    } else if (flag === "--timeout") out.timeoutSeconds = numberOption("--timeout", take());
    else if (flag === "--interval") out.intervalSeconds = numberOption("--interval", take());
    else if (flag !== "-" && flag.startsWith("-")) out.error = `Unknown option: ${flag}`;
    else positionals.push(arg);
  }
  return out;
}

export async function runRpcCommand(context: RpcCommandContext): Promise<number> {
  const [sub, ...rest] = context.argv;
  const options = parseOptions(rest);
  if (!sub || sub === "--help" || sub === "-h" || options.help) {
    context.stdout.write(RPC_USAGE);
    return sub ? 0 : 1;
  }
  if (options.error) {
    context.stderr.write(`${options.error}\n\n${RPC_USAGE}`);
    return 1;
  }
  const sleep = context.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const bridgeFilePath = options.bridgeFile ?? resolveMcpBridgeFilePath(context.env);
  const timeoutMs = options.timeoutSeconds !== undefined ? Math.round(options.timeoutSeconds * 1000) : undefined;
  switch (sub) {
    case "methods": {
      const methods = describeRpcMethods();
      context.stdout.write(
        options.json
          ? `${JSON.stringify({ methods }, null, 2)}\n`
          : `${methods.map((method) => `${method.name}${method.stdioOnly ? " (stdio only)" : ""}`).join("\n")}\n`,
      );
      return 0;
    }
    case "call":
      return runCall(context, options.positionals, createBridgeCaller(bridgeFilePath, context.version, timeoutMs));
    case "watch": {
      if (options.positionals.length !== 1) {
        context.stderr.write(`watch takes one task id.\n\n${RPC_USAGE}`);
        return 1;
      }
      const write = (value: unknown) => context.stdout.write(`${JSON.stringify(value)}\n`);
      try {
        const final = await watchTask({
          bridge: createBridgeCaller(bridgeFilePath, context.version),
          taskId: options.positionals[0] as string,
          intervalMs: Math.max(WATCH_MIN_INTERVAL_MS, Math.round((options.intervalSeconds ?? WATCH_DEFAULT_INTERVAL_MS / 1000) * 1000)),
          timeoutMs: Math.min(WATCH_MAX_TIMEOUT_MS, timeoutMs ?? WATCH_DEFAULT_TIMEOUT_MS),
          sleep,
          onStatus: (view) => write({ type: "status", ...view }),
        });
        write({ type: "settled", ...final });
        return 0;
      } catch (error) {
        const failure = error instanceof RpcError ? error.failure : { code: JSON_RPC_ERRORS.internal, message: String(error) };
        context.stderr.write(`${failure.message}\n`);
        return failure.code === JSON_RPC_ERRORS.watchTimeout ? 2 : 1;
      }
    }
    case "stdio":
      if (options.positionals.length > 0) {
        context.stderr.write(`stdio takes no arguments.\n\n${RPC_USAGE}`);
        return 1;
      }
      await runStdio(context, createBridgeCaller(bridgeFilePath, context.version, timeoutMs), sleep);
      return 0;
    default:
      context.stderr.write(`Unknown rpc command: ${sub}\n\n${RPC_USAGE}`);
      return 1;
  }
}

async function runCall(context: RpcCommandContext, positionals: string[], bridge: BridgeCaller): Promise<number> {
  if (positionals.length < 1 || positionals.length > 2) {
    context.stderr.write(`call takes a method and optional JSON params.\n\n${RPC_USAGE}`);
    return 1;
  }
  const method = positionals[0] as string;
  if (!isBridgeMethod(method)) {
    context.stderr.write(`Unknown method: ${method}. Run orvlet rpc methods to list them.\n`);
    return 1;
  }
  let params: unknown = {};
  try {
    const rawParams = positionals[1] === "-" ? await readStdinText(context.stdin) : positionals[1];
    if (rawParams !== undefined && rawParams.trim()) params = JSON.parse(rawParams);
  } catch (error) {
    context.stderr.write(`The params are not valid JSON: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  try {
    const result = await bridge(method, validateParams(method, params));
    context.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (error) {
    context.stderr.write(`${error instanceof RpcError ? error.message : String(error)}\n`);
    return 1;
  }
}

async function runStdio(context: RpcCommandContext, bridge: BridgeCaller, sleep: (ms: number) => Promise<void>): Promise<void> {
  const write = (message: Record<string, unknown>) => context.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const reply = (id: string | number | null | undefined, outcome: { result: unknown } | { error: RpcFailure }) => {
    if (id === undefined) return; // A notification is never answered.
    write({ id, ...outcome });
  };
  // At most MCP_BRIDGE_MAX_IN_FLIGHT requests run at once; later ones wait in arrival order.
  let active = 0;
  let watches = 0;
  const waiting: Array<() => void> = [];
  const acquire = async () => {
    if (active < MCP_BRIDGE_MAX_IN_FLIGHT) {
      active += 1;
      return;
    }
    await new Promise<void>((resolve) => waiting.push(resolve));
  };
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  };
  const pending = new Set<Promise<void>>();

  const handle = async (line: string) => {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      reply(null, { error: { code: JSON_RPC_ERRORS.parse, message: "Parse error: the line is not JSON." } });
      return;
    }
    if (Array.isArray(message)) {
      reply(null, { error: { code: JSON_RPC_ERRORS.invalidRequest, message: "Batches are not supported." } });
      return;
    }
    const parsed = requestSchema.safeParse(message);
    if (!parsed.success) {
      const id = typeof message === "object" && message !== null && "id" in message ? (message as { id: unknown }).id : null;
      reply(typeof id === "string" || typeof id === "number" ? id : null, {
        error: { code: JSON_RPC_ERRORS.invalidRequest, message: "Invalid request: expected { jsonrpc: \"2.0\", id, method, params? }." },
      });
      return;
    }
    const { id, method, params } = parsed.data;
    // A watch waits between polls without holding one of the request slots; watches have their own
    // budget (specs/script-rpc.md, "Ordering and limits").
    const isWatch = method === "tasks.watch";
    if (isWatch) {
      if (watches >= MAX_WATCHES) {
        reply(id, { error: { code: BUSY_CODE, message: "Too many watches.", data: { code: "busy" } } });
        return;
      }
      watches += 1;
    } else {
      await acquire();
    }
    try {
      if (method === "rpc.discover") {
        reply(id, { result: { methods: describeRpcMethods() } });
      } else if (isWatch) {
        const watch = watchParamsSchema.safeParse(params ?? {});
        if (!watch.success) throw new RpcError({ code: JSON_RPC_ERRORS.invalidParams, message: "Invalid params for tasks.watch: taskId is required; intervalMs is at least 1000." });
        const final = await watchTask({
          bridge,
          taskId: watch.data.taskId,
          intervalMs: watch.data.intervalMs ?? WATCH_DEFAULT_INTERVAL_MS,
          timeoutMs: watch.data.timeoutMs ?? WATCH_DEFAULT_TIMEOUT_MS,
          sleep,
          onStatus: (view) => write({ method: "tasks.status", params: { requestId: id ?? null, ...view } }),
        });
        reply(id, { result: final });
      } else if (isBridgeMethod(method)) {
        reply(id, { result: await bridge(method, validateParams(method, params)) });
      } else {
        throw new RpcError({ code: JSON_RPC_ERRORS.methodNotFound, message: `Method not found: ${method}` });
      }
    } catch (error) {
      reply(id, {
        error: error instanceof RpcError ? error.failure : { code: JSON_RPC_ERRORS.internal, message: "Internal error." },
      });
    } finally {
      if (isWatch) watches -= 1;
      else release();
    }
  };

  const lines = createInterface({ input: context.stdin, crlfDelay: Number.POSITIVE_INFINITY });
  for await (const line of lines) {
    if (!line.trim()) continue;
    if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
      reply(null, { error: { code: JSON_RPC_ERRORS.invalidRequest, message: "The line is longer than 1 MiB." } });
      continue;
    }
    const task = handle(line).catch((error: unknown) => {
      context.stderr.write(`orvlet rpc: ${error instanceof Error ? error.message : String(error)}\n`);
    });
    pending.add(task);
    void task.finally(() => pending.delete(task));
  }
  await Promise.all(pending);
}
