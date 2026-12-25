// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Native MCP tools for the Project Parity Ledger (`orvlet mcp serve`, specs/project-parity-ledger.md, row 3433).
// Delegates strictly to the single-owner IParityLedgerService, preserving workspace-identity isolation,
// path containment, hardened Git reads, append-only versioning, and caller write authorization.
import type { Tool } from "@modelcontextprotocol/server";
import type { IParityLedgerService } from "@orvlet/services";
import { createStandaloneParityLedgerService } from "@orvlet/services/node";
import {
  PARITY_STATUSES,
  canonicalParityApp,
  computeParityCounts,
  displayParityApp,
  extractRemainingGate,
  isParityRowOpen,
  normalizeParityStatus,
  replayParityRowsAt,
  type ParityLedgerWorkspaceRef,
  type ParityRow,
  type ParityRowChange,
  type ParitySourceAuditSnapshot,
} from "@orvlet/shared/parity-ledger";
import { z } from "zod";
import { isAllowedEnvironmentWriteCallerMode, type EnvironmentCallerMode } from "./environment-tools.js";
import type { ProjectToolResult } from "./project-tools.js";

const PATH_MAX_CHARS = 4_096;
const TEXT_MAX_CHARS = 8_000;
const QUERY_DEFAULT_LIMIT = 25;
const QUERY_MAX_LIMIT = 100;

const workspaceSchemaFields = {
  workspace_path: z.string().trim().min(1).max(PATH_MAX_CHARS).optional(),
  workspace_identity: z.string().trim().min(1).max(PATH_MAX_CHARS).optional(),
  ledger_dir: z.string().trim().min(1).max(PATH_MAX_CHARS).optional(),
};

const parityRowInputSchema = z
  .object({
    app: z.string().trim().min(1).max(200),
    g: z.string().trim().min(1).max(64).default("group1"),
    feature: z.string().trim().min(1).max(500),
    what: z.string().trim().min(1).max(TEXT_MAX_CHARS),
    status: z.enum(PARITY_STATUSES),
    evidence: z.string().max(TEXT_MAX_CHARS).default(""),
    notes: z.string().max(TEXT_MAX_CHARS).optional(),
    size: z.string().max(8).optional(),
    ownerPrerequisite: z.string().max(TEXT_MAX_CHARS).optional(),
  })
  .strict();

const parityChangeInputSchema = z
  .object({
    i: z.number().int().min(0),
    status: z.enum(PARITY_STATUSES),
    evidence: z.string().max(TEXT_MAX_CHARS).optional(),
    notes: z.string().max(TEXT_MAX_CHARS).optional(),
    size: z.string().max(8).optional(),
    feature: z.string().trim().min(1).max(500).optional(),
    what: z.string().trim().min(1).max(TEXT_MAX_CHARS).optional(),
    ownerPrerequisite: z.string().max(TEXT_MAX_CHARS).optional(),
  })
  .strict();

export const parityLedgerInputSchemas = {
  parity_ledger_query: z
    .object({
      ...workspaceSchemaFields,
      version_id: z.string().trim().min(1).max(64).optional(),
      row_id: z.number().int().min(0).optional(),
      status: z.enum(PARITY_STATUSES).optional(),
      app: z.string().trim().min(1).max(200).optional(),
      search: z.string().trim().min(1).max(500).optional(),
      open_only: z.boolean().optional(),
      limit: z.number().int().min(1).max(QUERY_MAX_LIMIT).default(QUERY_DEFAULT_LIMIT),
    })
    .strict(),
  parity_ledger_verify_hashes: z
    .object({
      ...workspaceSchemaFields,
      version_id: z.string().trim().min(1).max(64).optional(),
    })
    .strict(),
  parity_ledger_append_version: z
    .object({
      ...workspaceSchemaFields,
      title: z.string().trim().min(1).max(500),
      notes: z.array(z.string().trim().min(1).max(TEXT_MAX_CHARS)).max(50).optional(),
      added: z.array(parityRowInputSchema).max(200).optional(),
      changes: z.array(parityChangeInputSchema).max(200).optional(),
    })
    .strict()
    .refine((value) => (value.added?.length ?? 0) > 0 || (value.changes?.length ?? 0) > 0, {
      message: "Provide at least one entry in added or changes.",
    }),
  parity_ledger_export: z
    .object({
      ...workspaceSchemaFields,
      output_dir: z.string().trim().min(1).max(PATH_MAX_CHARS).optional(),
      project_name: z.string().trim().min(1).max(200).optional(),
      subtitle: z.string().trim().max(500).optional(),
      description: z.string().trim().max(TEXT_MAX_CHARS).optional(),
    })
    .strict(),
} as const;

export type ParityLedgerToolName = keyof typeof parityLedgerInputSchemas;

export function isParityLedgerToolName(name: string): name is ParityLedgerToolName {
  return Object.hasOwn(parityLedgerInputSchemas, name);
}

const workspaceJsonProperties = {
  workspace_path: {
    type: "string",
    description: "Absolute path to the local workspace (defaults to the server's default workspace).",
  },
  workspace_identity: {
    type: "string",
    description: "Optional logical workspace identity (workspaceIdentity?.trim() || workspacePath).",
  },
  ledger_dir: {
    type: "string",
    description: "Optional workspace-relative ledger directory override (auto-discovers .orvlet/parity-ledger then docs/parity-data).",
  },
} as const;

export const PARITY_LEDGER_TOOLS: readonly Tool[] = [
  {
    name: "parity_ledger_query",
    title: "Query Project Parity Ledger",
    description:
      "Read-only query over a local workspace's Project Parity Ledger. Returns metadata, version summary, KPI counts, source-audit counts, and filtered rows with remaining gates.",
    inputSchema: {
      type: "object",
      properties: {
        ...workspaceJsonProperties,
        version_id: { type: "string", description: "Version ID to replay (e.g. 'v12'); defaults to latest." },
        row_id: { type: "integer", minimum: 0, description: "Exact 0-based ledger row ID to inspect." },
        status: { type: "string", enum: [...PARITY_STATUSES], description: "Filter by exact status." },
        app: { type: "string", description: "Filter by canonical or display app/product name." },
        search: { type: "string", description: "Case-insensitive substring search across feature, criterion, evidence, and notes." },
        open_only: { type: "boolean", description: "When true, return only open rows (Partial, Missing, Blocked on owner)." },
        limit: { type: "integer", minimum: 1, maximum: QUERY_MAX_LIMIT, default: QUERY_DEFAULT_LIMIT },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "parity_ledger_verify_hashes",
    title: "Verify Parity Ledger Source Hashes",
    description:
      "Read-only live disk SHA-256 verification of every pinned source file in the workspace parity ledger's source-audit snapshot against disk bytes and current Git HEAD.",
    inputSchema: {
      type: "object",
      properties: {
        ...workspaceJsonProperties,
        version_id: { type: "string", description: "Optional audit snapshot version ID; defaults to latest." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "parity_ledger_append_version",
    title: "Append Parity Ledger Version",
    description:
      "Append an immutable v(N+1) version with new rows and/or row assessment updates to a local workspace parity ledger. Refuses subagents and plan/read-only callers.",
    inputSchema: {
      type: "object",
      properties: {
        ...workspaceJsonProperties,
        title: { type: "string", minLength: 1, description: "Short summary title for the new version." },
        notes: { type: "array", items: { type: "string" }, description: "Optional version summary notes." },
        added: { type: "array", items: { type: "object" }, description: "Optional new rows to append." },
        changes: { type: "array", items: { type: "object" }, description: "Optional row assessment updates keyed by 0-based index `i`." },
      },
      required: ["title"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "parity_ledger_export",
    title: "Export Standalone Parity Ledger Bundle",
    description:
      "Export a standalone offline-ready Clean Pro HTML viewer + parity-data JSON bundle inside a workspace-contained directory. Refuses subagents and plan/read-only callers.",
    inputSchema: {
      type: "object",
      properties: {
        ...workspaceJsonProperties,
        output_dir: { type: "string", description: "Optional workspace-relative export directory." },
        project_name: { type: "string", description: "Optional display project name override for the exported viewer." },
        subtitle: { type: "string", description: "Optional subtitle override." },
        description: { type: "string", description: "Optional description override." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
];

export interface ParityLedgerToolContext {
  readonly service?: IParityLedgerService;
  readonly defaultWorkspace?: string;
  readonly isSubagent?: boolean;
  readonly callerMode?: EnvironmentCallerMode;
}

let sharedDefaultService: IParityLedgerService | null = null;

function resolveService(ctx: ParityLedgerToolContext): IParityLedgerService {
  if (ctx.service) return ctx.service;
  if (!sharedDefaultService) sharedDefaultService = createStandaloneParityLedgerService();
  return sharedDefaultService;
}

function resolveWorkspaceRef(
  args: { workspace_path?: string; workspace_identity?: string; ledger_dir?: string },
  ctx: ParityLedgerToolContext,
): ParityLedgerWorkspaceRef | null {
  const workspacePath = args.workspace_path?.trim() || ctx.defaultWorkspace?.trim();
  if (!workspacePath) return null;
  return {
    workspacePath,
    ...(args.workspace_identity ? { workspaceIdentity: args.workspace_identity } : {}),
    ...(args.ledger_dir ? { ledgerDir: args.ledger_dir } : {}),
  };
}

function checkWriteAuthorization(ctx: ParityLedgerToolContext, toolName: string): string | null {
  if (ctx.isSubagent) {
    return `${toolName} cannot be called by a delegated subagent.`;
  }
  const mode = ctx.callerMode ?? "default";
  if (!isAllowedEnvironmentWriteCallerMode(mode)) {
    return `${toolName} requires a writable caller mode (default or full-access); current mode "${mode}" is read-only.`;
  }
  return null;
}

function summarizeSourceAudit(audits: readonly ParitySourceAuditSnapshot[], versionId: string) {
  const snapshot = audits.find((entry) => entry.ledgerVersion === versionId) ?? audits.at(-1) ?? null;
  if (!snapshot) return null;
  const counts: Record<string, number> = {
    "Fully integrated": 0,
    "Partly integrated": 0,
    "Not integrated": 0,
    "Awaiting source audit": 0,
  };
  const recorded = new Set<number>();
  for (const record of snapshot.records) {
    recorded.add(record.row);
    counts[record.state] = (counts[record.state] ?? 0) + 1;
  }
  if (snapshot.scope) {
    for (const id of snapshot.scope) {
      if (!recorded.has(id)) counts["Awaiting source audit"] = (counts["Awaiting source audit"] ?? 0) + 1;
    }
  }
  return {
    ledger_version: snapshot.ledgerVersion,
    reviewed_utc: snapshot.reviewedUTC,
    source_head: snapshot.sourceHead,
    summary: snapshot.summary,
    counts,
  };
}

export async function runParityLedgerTool(
  name: ParityLedgerToolName,
  input: unknown,
  ctx: ParityLedgerToolContext,
): Promise<ProjectToolResult> {
  const service = resolveService(ctx);
  try {
    if (name === "parity_ledger_query") {
      const args = input as z.infer<(typeof parityLedgerInputSchemas)["parity_ledger_query"]>;
      const workspace = resolveWorkspaceRef(args, ctx);
      if (!workspace) return { error: "workspace_path is required when no default workspace is configured." };
      const snapshot = await service.loadLedger({ workspace });
      if (!snapshot) {
        return { error: `No parity ledger found in workspace "${workspace.workspacePath}".` };
      }
      const versionIndex = args.version_id
        ? snapshot.versions.findIndex((ver) => ver.id === args.version_id)
        : snapshot.versions.length - 1;
      if (versionIndex < 0) {
        return { error: `Version "${args.version_id}" not found in parity ledger.` };
      }
      const selectedVersion = snapshot.versions[versionIndex]!;
      const replayed = replayParityRowsAt(snapshot.baseRows, snapshot.versions, versionIndex);
      const counts = computeParityCounts(replayed);
      const needle = args.search?.toLowerCase();
      const targetApp = args.app ? canonicalParityApp(args.app, snapshot.meta.appAliases).toLowerCase() : null;
      const filtered = replayed.filter((row) => {
        if (args.row_id !== undefined && row.ledgerIndex !== args.row_id) return false;
        if (args.status && normalizeParityStatus(row.status) !== args.status) return false;
        if (args.open_only && !isParityRowOpen(row)) return false;
        if (targetApp) {
          const canonical = canonicalParityApp(row.app, snapshot.meta.appAliases).toLowerCase();
          const displayed = displayParityApp(canonical, snapshot.meta.appDisplayNames).toLowerCase();
          if (canonical !== targetApp && displayed !== targetApp) return false;
        }
        if (needle) {
          const haystack = `${row.feature}\n${row.what}\n${row.evidence}\n${row.notes ?? ""}\n${row.app}`.toLowerCase();
          if (!haystack.includes(needle)) return false;
        }
        return true;
      });
      const rows = filtered.slice(0, args.limit).map((row) => {
        const canonicalApp = canonicalParityApp(row.app, snapshot.meta.appAliases);
        return {
          id: row.ledgerIndex,
          app: canonicalApp,
          app_display: displayParityApp(canonicalApp, snapshot.meta.appDisplayNames),
          group: row.g,
          feature: row.feature,
          what: row.what,
          status: normalizeParityStatus(row.status),
          evidence: row.evidence,
          notes: row.notes ?? "",
          remaining_gate: extractRemainingGate(row),
          changed_in: row.changedIn,
        };
      });
      return {
        value: {
          workspace_key: snapshot.workspaceKey,
          ledger_dir: snapshot.ledgerDir,
          project_name: snapshot.meta.projectName,
          latest_version: snapshot.versions.at(-1)?.id ?? selectedVersion.id,
          selected_version: {
            id: selectedVersion.id,
            date: selectedVersion.date,
            title: selectedVersion.title,
          },
          git_head: snapshot.gitHead,
          counts,
          source_audit: summarizeSourceAudit(snapshot.sourceAudits, selectedVersion.id),
          matched_rows: filtered.length,
          truncated: filtered.length > rows.length,
          rows,
        },
      };
    }

    if (name === "parity_ledger_verify_hashes") {
      const args = input as z.infer<(typeof parityLedgerInputSchemas)["parity_ledger_verify_hashes"]>;
      const workspace = resolveWorkspaceRef(args, ctx);
      if (!workspace) return { error: "workspace_path is required when no default workspace is configured." };
      const verification = await service.verifySourceAudit({
        workspace,
        ...(args.version_id ? { versionId: args.version_id } : {}),
      });
      return { value: verification };
    }

    const writeError = checkWriteAuthorization(ctx, name);
    if (writeError) return { error: writeError };

    if (name === "parity_ledger_append_version") {
      const args = input as z.infer<(typeof parityLedgerInputSchemas)["parity_ledger_append_version"]>;
      const workspace = resolveWorkspaceRef(args, ctx);
      if (!workspace) return { error: "workspace_path is required when no default workspace is configured." };
      const next = await service.appendVersion({
        workspace,
        title: args.title,
        ...(args.notes ? { notes: args.notes } : {}),
        ...(args.added ? { added: args.added as ParityRow[] } : {}),
        ...(args.changes ? { changes: args.changes as ParityRowChange[] } : {}),
      });
      const latest = next.versions.at(-1)!;
      const replayed = replayParityRowsAt(next.baseRows, next.versions, next.versions.length - 1);
      return {
        value: {
          workspace_key: next.workspaceKey,
          ledger_dir: next.ledgerDir,
          version_id: latest.id,
          date: latest.date,
          title: latest.title,
          added_count: latest.added?.length ?? 0,
          changes_count: latest.changes.length,
          counts: computeParityCounts(replayed),
        },
      };
    }

    const args = input as z.infer<(typeof parityLedgerInputSchemas)["parity_ledger_export"]>;
    const workspace = resolveWorkspaceRef(args, ctx);
    if (!workspace) return { error: "workspace_path is required when no default workspace is configured." };
    const exported = await service.exportBundle({
      workspace,
      ...(args.output_dir ? { exportDir: args.output_dir } : {}),
      ...(args.project_name ? { projectName: args.project_name } : {}),
      ...(args.subtitle ? { subtitle: args.subtitle } : {}),
      ...(args.description ? { description: args.description } : {}),
    });
    return { value: exported };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
