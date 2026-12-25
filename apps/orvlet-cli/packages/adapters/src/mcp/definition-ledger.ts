import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { McpToolDefinitionChange, McpToolDescriptor } from "@orvlet/contracts";

// specs/mcp-tool-definition-changes.md: per server (name + command-or-URL fingerprint) and tool, the
// hashes of what the server showed in an earlier session. Hashes only, never the text.

const LEDGER_VERSION = 1;

interface ToolRecord {
  hash: string;
  descriptionHash: string;
  titleHash: string;
  schemaHash: string;
  recordedAt: number;
}

interface LedgerFile {
  version: typeof LEDGER_VERSION;
  servers: Record<string, { tools: Record<string, ToolRecord> }>;
}

export interface McpDefinitionLedger {
  /** Records unseen tools and marks tools whose definition differs from the record as changed. */
  apply(serverName: string, fingerprint: string, tools: McpToolDescriptor[]): Promise<McpToolDescriptor[]>;
  /** Replaces the record with the tool's current definition when `definitionHash` names it. */
  approve(serverName: string, fingerprint: string, tool: McpToolDescriptor, definitionHash: string): Promise<boolean>;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

const sha = (value: unknown): string => createHash("sha256").update(canonicalJson(value)).digest("hex");

export function toolDefinitionRecord(tool: McpToolDescriptor, now = Date.now()): ToolRecord {
  const description = tool.description ?? "";
  const title = tool.title ?? "";
  const schema = tool.inputSchema ?? {};
  return {
    hash: sha({ name: tool.toolName, description, title, inputSchema: schema }),
    descriptionHash: sha(description),
    titleHash: sha(title),
    schemaHash: sha(schema),
    recordedAt: now,
  };
}

function diffFields(previous: ToolRecord, current: ToolRecord): McpToolDefinitionChange["fields"] {
  const fields: McpToolDefinitionChange["fields"] = [];
  if (previous.descriptionHash !== current.descriptionHash) fields.push("description");
  if (previous.titleHash !== current.titleHash) fields.push("title");
  if (previous.schemaHash !== current.schemaHash) fields.push("inputSchema");
  return fields;
}

const emptyLedger = (): LedgerFile => ({ version: LEDGER_VERSION, servers: {} });

function parseLedger(raw: string): LedgerFile {
  try {
    const parsed = JSON.parse(raw) as Partial<LedgerFile>;
    if (parsed?.version !== LEDGER_VERSION || typeof parsed.servers !== "object" || parsed.servers === null) return emptyLedger();
    return parsed as LedgerFile;
  } catch {
    // An unreadable record is no baseline; it never blocks a server.
    return emptyLedger();
  }
}

export function createMcpDefinitionLedger(filePath?: string): McpDefinitionLedger {
  let memory: LedgerFile | undefined;
  let queue: Promise<unknown> = Promise.resolve();

  const load = async (): Promise<LedgerFile> => {
    if (!filePath) return (memory ??= emptyLedger());
    const raw = await readFile(filePath, "utf8").catch(() => undefined);
    return raw === undefined ? emptyLedger() : parseLedger(raw);
  };
  const save = async (ledger: LedgerFile): Promise<void> => {
    if (!filePath) {
      memory = ledger;
      return;
    }
    await mkdir(dirname(filePath), { recursive: true });
    const temp = `${filePath}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(ledger), { mode: 0o600 });
    await rename(temp, filePath);
  };
  // Writes are serialised in this process; the last writer wins across processes.
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };
  const key = (serverName: string, fingerprint: string) => `${serverName}\n${fingerprint}`;

  return {
    apply: (serverName, fingerprint, tools) =>
      serial(async () => {
        const ledger = await load();
        const server = (ledger.servers[key(serverName, fingerprint)] ??= { tools: {} });
        let dirty = false;
        const result = tools.map((tool) => {
          const current = toolDefinitionRecord(tool);
          const previous = server.tools[tool.toolName];
          if (!previous) {
            server.tools[tool.toolName] = current;
            dirty = true;
            return tool;
          }
          if (previous.hash === current.hash) return tool;
          return { ...tool, definitionChange: { fields: diffFields(previous, current), previousHash: previous.hash, currentHash: current.hash } };
        });
        if (dirty) await save(ledger).catch(() => undefined);
        return result;
      }),
    approve: (serverName, fingerprint, tool, definitionHash) =>
      serial(async () => {
        const current = toolDefinitionRecord(tool);
        if (current.hash !== definitionHash) return false;
        const ledger = await load();
        const server = (ledger.servers[key(serverName, fingerprint)] ??= { tools: {} });
        server.tools[tool.toolName] = current;
        await save(ledger);
        return true;
      }),
  };
}
