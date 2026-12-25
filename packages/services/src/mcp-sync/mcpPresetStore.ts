// Local Host store of user-owned MCP connection presets (specs/mcp-presets.md). The Host is the only
// owner of `{dataRoot}/mcp-presets/presets.json`; nothing here touches MCP server configuration,
// starts a server or uses the network.
import { createHash, randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import {
  MCP_PRESET_FILE_MAX_BYTES,
  MCP_PRESET_FILE_MAX_ENTRIES,
  parseMcpPresetFile,
  type McpPreset,
  type McpPresetFileInspection,
  type McpPresetListResult,
  type McpPresetSaveRequest,
  type McpPresetSaveResult,
} from "@orvlet/shared";
import { getOrvletDataRootDir } from "../paths.js";

const REVIEW_TTL_MS = 30 * 60_000;
const MAX_STAGED_REVIEWS = 3;
const STORE_VERSION = 1;
export const MCP_PRESETS_UNREADABLE_MESSAGE =
  "The saved MCP presets could not be read; nothing was changed.";
const REVIEW_EXPIRED_MESSAGE = "The preset file review expired. Import the file again.";

const optionalText = z.string().optional();
const storedPresetSchema = z.object({
  id: z.string().regex(/^[0-9a-f]{32}$/u),
  name: z.string().min(1),
  title: optionalText,
  description: optionalText,
  server: z.object({
    type: z.enum(["stdio", "http", "sse"]),
    command: optionalText,
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    url: optionalText,
    headers: z.record(z.string(), z.string()).optional(),
    oauth: z
      .object({ clientId: optionalText, clientName: optionalText, scope: optionalText, redirectPath: optionalText })
      .optional(),
  }),
  secretInputs: z.array(z.string()),
  origin: z.object({
    kind: z.literal("file"),
    fileName: z.string().min(1),
    sha256: z.string().regex(/^[0-9a-f]{64}$/u),
    entryName: z.string(),
    importedAt: z.string(),
    declaredSource: z.object({ name: optionalText, url: optionalText }).optional(),
  }),
  savedAt: z.string(),
});
const storeFileSchema = z.object({ version: z.number().int(), presets: z.array(z.unknown()) });
const saveRequestSchema = z.object({
  inspectionId: z.string().min(1).max(100),
  keys: z.array(z.string().max(200)).max(MCP_PRESET_FILE_MAX_ENTRIES),
});
const deleteRequestSchema = z.object({ id: z.string().regex(/^[0-9a-f]{32}$/u) });

type StoreRead =
  | { kind: "ok"; raw: unknown[]; presets: McpPreset[] }
  | { kind: "unreadable" };

interface StagedReview {
  inspection: McpPresetFileInspection;
  importedAt: string;
}

export interface McpPresetStoreOptions {
  /** Defaults to `{dataRoot}/mcp-presets/presets.json`. */
  filePath?: string;
  now?: () => Date;
}

export interface McpPresetStore {
  list(): Promise<McpPresetListResult>;
  inspectFile(request: { filePath: string }): Promise<McpPresetFileInspection>;
  save(request: McpPresetSaveRequest): Promise<McpPresetSaveResult>;
  remove(request: { id: string }): Promise<{ deleted: boolean }>;
}

/** Same file content and entry name → same preset, so saving again replaces instead of duplicating. */
export function mcpPresetId(fileSha256: string, entryName: string): string {
  return createHash("sha256").update(`${fileSha256}\n${entryName}`).digest("hex").slice(0, 32);
}

function rawId(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const id = (value as { id?: unknown }).id;
  return typeof id === "string" ? id : undefined;
}

export function createMcpPresetStore(options: McpPresetStoreOptions = {}): McpPresetStore {
  const filePath = options.filePath ?? join(getOrvletDataRootDir(), "mcp-presets", "presets.json");
  const now = options.now ?? (() => new Date());
  const staged = new Map<string, StagedReview>();

  async function readStore(): Promise<StoreRead> {
    let text: string;
    try {
      text = await readFile(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "ok", raw: [], presets: [] };
      return { kind: "unreadable" };
    }
    let envelope: z.infer<typeof storeFileSchema>;
    try {
      envelope = storeFileSchema.parse(JSON.parse(text) as unknown);
    } catch {
      return { kind: "unreadable" };
    }
    // Entries this version cannot read stay in the file untouched; they are only not listed.
    const presets: McpPreset[] = [];
    for (const entry of envelope.presets) {
      const parsed = storedPresetSchema.safeParse(entry);
      if (parsed.success) presets.push(parsed.data as McpPreset);
    }
    return { kind: "ok", raw: envelope.presets, presets };
  }

  async function writeStore(raw: unknown[]): Promise<void> {
    await atomicWritePrivateTextFile(filePath, `${JSON.stringify({ version: STORE_VERSION, presets: raw }, null, 2)}\n`);
  }

  function pruneStaged(): void {
    const time = now().getTime();
    for (const [id, entry] of staged) {
      if (new Date(entry.inspection.expiresAt).getTime() <= time) staged.delete(id);
    }
    while (staged.size >= MAX_STAGED_REVIEWS) {
      const oldest = staged.keys().next().value;
      if (oldest === undefined) break;
      staged.delete(oldest);
    }
  }

  return {
    async list() {
      const store = await readStore();
      if (store.kind === "unreadable") {
        throw new Error(`The saved MCP presets could not be read. Repair or remove ${filePath}.`);
      }
      return { presets: store.presets };
    },

    async inspectFile(request) {
      const path = typeof request?.filePath === "string" ? request.filePath.trim() : "";
      if (!path) throw new Error("Choose a preset file.");
      const info = await stat(path);
      if (!info.isFile()) throw new Error("Choose a preset file.");
      if (info.size > MCP_PRESET_FILE_MAX_BYTES) throw new Error("The preset file is larger than 1 MiB.");
      const bytes = await readFile(path);
      if (bytes.length > MCP_PRESET_FILE_MAX_BYTES) throw new Error("The preset file is larger than 1 MiB.");
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const parsed = parseMcpPresetFile(bytes.toString("utf8"));
      const store = await readStore();
      const savedIds = new Set(store.kind === "ok" ? store.presets.map((preset) => preset.id) : []);
      const time = now();
      const inspection: McpPresetFileInspection = {
        inspectionId: randomUUID(),
        fileName: basename(path),
        sha256,
        format: parsed.format,
        ...(parsed.declaredSource ? { declaredSource: parsed.declaredSource } : {}),
        candidates: parsed.candidates.map((candidate) => {
          const id = mcpPresetId(sha256, candidate.key);
          return { ...candidate, ...(savedIds.has(id) ? { savedPresetId: id } : {}) };
        }),
        rejected: parsed.rejected,
        expiresAt: new Date(time.getTime() + REVIEW_TTL_MS).toISOString(),
      };
      pruneStaged();
      staged.set(inspection.inspectionId, { inspection, importedAt: time.toISOString() });
      return inspection;
    },

    async save(request) {
      const { inspectionId, keys } = saveRequestSchema.parse(request);
      pruneStaged();
      const review = staged.get(inspectionId);
      if (!review) throw new Error(REVIEW_EXPIRED_MESSAGE);
      const selected = [...new Set(keys)];
      if (selected.length === 0) throw new Error("Select at least one preset to save.");
      const { inspection } = review;
      const byKey = new Map(inspection.candidates.map((candidate) => [candidate.key, candidate]));
      const savedAt = now().toISOString();
      const presets = selected.map((key): McpPreset => {
        const candidate = byKey.get(key);
        if (!candidate) throw new Error(`“${key}” is not a valid entry of the reviewed file.`);
        return {
          id: mcpPresetId(inspection.sha256, key),
          name: candidate.name,
          ...(candidate.title ? { title: candidate.title } : {}),
          ...(candidate.description ? { description: candidate.description } : {}),
          server: candidate.server,
          secretInputs: [...candidate.secretInputs],
          origin: {
            kind: "file",
            fileName: inspection.fileName,
            sha256: inspection.sha256,
            entryName: key,
            importedAt: review.importedAt,
            ...(inspection.declaredSource ? { declaredSource: inspection.declaredSource } : {}),
          },
          savedAt,
        };
      });
      const ids = new Set(presets.map((preset) => preset.id));
      await withFileLock(filePath, async () => {
        const store = await readStore();
        if (store.kind === "unreadable") throw new Error(MCP_PRESETS_UNREADABLE_MESSAGE);
        const kept = store.raw.filter((entry) => !ids.has(rawId(entry) ?? ""));
        await writeStore([...kept, ...presets]);
      });
      return { saved: presets };
    },

    async remove(request) {
      const { id } = deleteRequestSchema.parse(request);
      return await withFileLock(filePath, async () => {
        const store = await readStore();
        if (store.kind === "unreadable") throw new Error(MCP_PRESETS_UNREADABLE_MESSAGE);
        const kept = store.raw.filter((entry) => rawId(entry) !== id);
        if (kept.length === store.raw.length) return { deleted: false };
        await writeStore(kept);
        return { deleted: true };
      });
    },
  };
}
