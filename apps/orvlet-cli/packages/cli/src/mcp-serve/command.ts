// `orvlet mcp serve [--bridge-file <path>]` (specs/mcp-server-mode.md): serve MCP on stdin/stdout
// until the client closes stdin. stdout carries only MCP messages; diagnostics go to stderr.
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";
import type { SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import { MCP_BRIDGE_PR_CI_APPROVAL_METHODS, isMcpBridgePrCiMethod } from "@orvlet/shared/mcp-bridge";
import { isValidScopedCollectionId } from "@orvlet/shared/knowledge-rag-mcp";
import {
  createLocalScopedCollectionRag,
  type ScopedCollectionRagBackend,
} from "@orvlet/services/knowledge/scopedCollectionRag";
import { callMcpBridge, resolveMcpBridgeFilePath } from "./bridge-client.js";
import { createCollectionRagMcpServer } from "./collection-rag-mcp.js";
import { createOrvletMcpServer, type McpBridgeCaller, type OrvletMcpServerDeps } from "./server.js";

const START_TIMEOUT_MS = 50_000 + 30_000;
// `request_secret` (row 3127): the window's card waits for the user up to their own 10-minute limit;
// the socket call outlives the card so the note arrives instead of "Orvlet did not answer".
const SECRET_REQUEST_TIMEOUT_MS = 10 * 60_000 + 45_000;

export interface McpServeCommandContext {
  /** Arguments after `mcp`. */
  argv: readonly string[];
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  version: string;
  /** Optional injected scoped RAG backend for `--collection <id>` (defaults to local knowledge store). */
  scopedRagBackend?: ScopedCollectionRagBackend;
  /** Authenticated workspace-bound durable workflow owner supplied by the host (specs/server-workflows.md). */
  workflowEngine?: OrvletMcpServerDeps["workflowEngine"];
}

export const MCP_SERVE_USAGE = [
  "Usage: orvlet mcp serve [--bridge-file <path>] [--tools <name,name,...>] [--label <text>] [--transcript-file <path>] [--skills-dir <dir>] [--progressive] [--subagent]",
  "       orvlet mcp serve --collection <collectionId> [--knowledge-dir <dir>]",
  "",
  "Serves Orvlet as an MCP server on stdin/stdout for another app on this Mac.",
  "Turn on Settings → MCP → Use Orvlet from other apps in Orvlet and copy the snippet shown there.",
  "--collection <collectionId> runs an isolated read-only RAG MCP server exposing strictly search_collection and read_collection_passage for that single opt-in collection.",
  "--skills-dir <dir> publishes a local skills folder through the MCP Skills extension (io.modelcontextprotocol/skills, SEP-2640).",
  "--tools limits the tools offered to that allowlist; --label is the name bridge calls carry; --progressive exposes a compact core catalog + tool_search with tools/list_changed.",
  "",
].join("\n");

interface ServeArgs {
  bridgeFile?: string;
  tools?: readonly string[];
  label?: string;
  transcriptFile?: string;
  skillsDir?: string;
  isSubagent?: boolean;
  progressive?: boolean;
  workspace?: string;
  taskId?: string;
  collection?: string;
  knowledgeDir?: string;
}

function parseArgs(argv: readonly string[]): ServeArgs | { error: string } | { help: true } {
  if (argv[0] !== "serve") return { error: argv[0] ? `Unknown mcp command: ${argv[0]}` : "Missing mcp command." };
  let bridgeFile: string | undefined;
  let tools: readonly string[] | undefined;
  let label: string | undefined;
  let transcriptFile: string | undefined;
  let skillsDir: string | undefined;
  let isSubagent = false;
  let progressive = false;
  let workspace: string | undefined;
  let taskId: string | undefined;
  let collection: string | undefined;
  let knowledgeDir: string | undefined;
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--subagent") {
      isSubagent = true;
      continue;
    }
    if (arg === "--progressive") {
      progressive = true;
      continue;
    }
    const take = (name: string): string | undefined | { error: string } => {
      const inline = arg?.startsWith(`${name}=`) ? arg.slice(name.length + 1) : undefined;
      if (inline !== undefined) return inline || { error: `${name} needs a value.` };
      if (arg !== name) return undefined;
      const value = argv[index + 1];
      if (!value) return { error: `${name} needs a value.` };
      index += 1;
      return value;
    };
    const bridge = take("--bridge-file");
    if (bridge && typeof bridge === "object") return bridge;
    if (typeof bridge === "string") {
      bridgeFile = bridge;
      continue;
    }
    const toolValue = take("--tools");
    if (toolValue && typeof toolValue === "object") return toolValue;
    if (typeof toolValue === "string") {
      const names = toolValue.split(",").map((name) => name.trim()).filter(Boolean);
      if (names.length === 0) return { error: "--tools needs at least one tool name." };
      tools = [...new Set(names)].slice(0, 64);
      continue;
    }
    const transcriptValue = take("--transcript-file");
    if (transcriptValue && typeof transcriptValue === "object") return transcriptValue;
    if (typeof transcriptValue === "string") {
      transcriptFile = transcriptValue;
      continue;
    }
    const labelValue = take("--label");
    if (labelValue && typeof labelValue === "object") return labelValue;
    if (typeof labelValue === "string") {
      label = labelValue.slice(0, 100);
      continue;
    }
    const workspaceValue = take("--workspace");
    if (workspaceValue && typeof workspaceValue === "object") return workspaceValue;
    if (typeof workspaceValue === "string") {
      workspace = workspaceValue;
      continue;
    }
    const taskIdValue = take("--task-id");
    if (taskIdValue && typeof taskIdValue === "object") return taskIdValue;
    if (typeof taskIdValue === "string") {
      taskId = taskIdValue;
      continue;
    }
    const collectionValue = take("--collection");
    if (collectionValue && typeof collectionValue === "object") return collectionValue;
    if (typeof collectionValue === "string") {
      if (!isValidScopedCollectionId(collectionValue.trim())) {
        return { error: `Invalid --collection id: ${collectionValue}` };
      }
      collection = collectionValue.trim();
      continue;
    }
    const knowledgeDirValue = take("--knowledge-dir");
    if (knowledgeDirValue && typeof knowledgeDirValue === "object") return knowledgeDirValue;
    if (typeof knowledgeDirValue === "string") {
      knowledgeDir = knowledgeDirValue;
      continue;
    }
    const skillsDirValue = take("--skills-dir");
    if (skillsDirValue && typeof skillsDirValue === "object") return skillsDirValue;
    if (typeof skillsDirValue === "string") {
      skillsDir = skillsDirValue;
      continue;
    }
    return { error: `Unknown option: ${arg}` };
  }
  return {
    ...(bridgeFile ? { bridgeFile } : {}),
    ...(tools ? { tools } : {}),
    ...(label ? { label } : {}),
    ...(transcriptFile ? { transcriptFile } : {}),
    ...(skillsDir ? { skillsDir } : {}),
    ...(isSubagent ? { isSubagent: true } : {}),
    ...(progressive ? { progressive: true } : {}),
    ...(workspace ? { workspace } : {}),
    ...(taskId ? { taskId } : {}),
    ...(collection ? { collection } : {}),
    ...(knowledgeDir ? { knowledgeDir } : {}),
  };
}

export async function runMcpServeCommand(context: McpServeCommandContext): Promise<number> {
  const parsed = parseArgs(context.argv);
  if ("help" in parsed) {
    context.stderr.write(MCP_SERVE_USAGE);
    return 0;
  }
  if ("error" in parsed) {
    context.stderr.write(`${parsed.error}\n\n${MCP_SERVE_USAGE}`);
    return 1;
  }
  const bridgeFilePath = parsed.bridgeFile ?? resolveMcpBridgeFilePath(context.env);
  const needsConfirmTimeout = (method: string, params: unknown): boolean =>
    method === "tasks.start" ||
    method === "tasks.send" ||
    method === "tasks.sendAttachments" ||
    method === "tasks.interrupt" ||
    method === "tasks.update" ||
    method === "tasks.setConfig" ||
    method === "tasks.move" ||
    method === "theme.registrySet" ||
    (method === "tasks.queue" && (params as { action?: string } | undefined)?.action !== "list") ||
    (isMcpBridgePrCiMethod(method) && MCP_BRIDGE_PR_CI_APPROVAL_METHODS.has(method));
  const bridge: McpBridgeCaller = (method, params, client) =>
    callMcpBridge(method, params, {
      bridgeFilePath,
      client,
      ...(needsConfirmTimeout(method, params) ? { timeoutMs: START_TIMEOUT_MS } : {}),
      ...(method === "secrets.request" ? { timeoutMs: SECRET_REQUEST_TIMEOUT_MS } : {}),
    });
  const isSubagent =
    parsed.isSubagent === true ||
    context.env.ORVLET_MCP_IS_SUBAGENT === "1" ||
    context.env.ORVLET_MCP_IS_SUBAGENT === "true";
  const progressive =
    parsed.progressive === true ||
    context.env.ORVLET_MCP_PROGRESSIVE === "1" ||
    context.env.ORVLET_MCP_PROGRESSIVE === "true";
  const defaultWorkspace = (parsed.workspace ?? context.env.ORVLET_MCP_WORKSPACE)?.trim() || undefined;
  const defaultTaskId = (parsed.taskId ?? context.env.ORVLET_MCP_TASK_ID)?.trim() || undefined;
  const log = (line: string) => {
    context.stderr.write(`${line}\n`);
  };

  const transport = new StdioServerTransport(
    context.stdin as NodeJS.ReadStream,
    context.stdout as NodeJS.WriteStream,
  );
  const collectionId = parsed.collection;
  const skillsDir = (parsed.skillsDir ?? context.env.ORVLET_MCP_SKILLS_DIR)?.trim() || undefined;
  let skillsCatalog: SkillCatalog | undefined;
  if (!collectionId && skillsDir) {
    try {
      skillsCatalog = await loadSkills(skillsDir, {
        cacheHint: { ttlMs: 30_000, cacheScope: "private" },
        onWarning: (warning) => log(`orvlet mcp serve: skill warning (${warning.path}): ${warning.message}`),
      });
    } catch (error) {
      log(`orvlet mcp serve: failed to load skills from ${skillsDir}: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  const scopedBackend = collectionId
    ? (context.scopedRagBackend ??
      createLocalScopedCollectionRag(parsed.knowledgeDir ?? context.env.ORVLET_KNOWLEDGE_DIR?.trim()))
    : undefined;
  const handle = serveStdio(
    () =>
      collectionId && scopedBackend
        ? createCollectionRagMcpServer({
            collectionId,
            version: context.version,
            backend: scopedBackend,
            log,
          })
        : createOrvletMcpServer({
            bridge,
            version: context.version,
            log,
            ...("tools" in parsed && parsed.tools ? { tools: parsed.tools } : {}),
            ...("label" in parsed && parsed.label ? { label: parsed.label } : {}),
            ...("transcriptFile" in parsed && parsed.transcriptFile ? { transcriptFile: parsed.transcriptFile } : {}),
            ...(skillsCatalog ? { skillsCatalog } : {}),
            ...(isSubagent ? { isSubagent: true } : {}),
            ...(progressive ? { progressive: true } : {}),
            ...(defaultWorkspace ? { defaultWorkspace } : {}),
            ...(defaultTaskId ? { defaultTaskId } : {}),
            ...(context.workflowEngine ? { workflowEngine: context.workflowEngine } : {}),
          }),
    {
      transport,
      onerror: (error) => log(`orvlet mcp serve: ${error.message}`),
    },
  );
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    context.stdin.once("end", finish);
    context.stdin.once("close", finish);
    context.stdout.once("error", finish);
  });
  await handle.close().catch(() => undefined);
  return 0;
}
