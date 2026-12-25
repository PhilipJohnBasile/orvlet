// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Session-scoped progressive MCP tool discovery for `orvlet mcp serve --progressive`
// (specs/mcp-server-mode.md, WS-2A). Starts with a compact core toolset + `tool_search`,
// unlocks matched permitted tools per MCP session, and triggers `notifications/tools/list_changed`.
import type { Tool } from "@modelcontextprotocol/server";
import { z } from "zod";

export const TOOL_SEARCH_NAME = "tool_search";
const TOOL_SEARCH_MAX_QUERY_CHARS = 500;
const TOOL_SEARCH_DEFAULT_LIMIT = 10;
const TOOL_SEARCH_MAX_LIMIT = 20;

export const TOOL_SEARCH_CATEGORIES = [
  "tasks",
  "queue",
  "projects",
  "issues",
  "pr_ci",
  "visual",
  "attachments",
  "secrets",
  "models_usage",
  "knowledge",
  "messages",
  "environment",
  "workflows",
] as const;

export type ToolSearchCategory = (typeof TOOL_SEARCH_CATEGORIES)[number];

/** Compact initial core tools listed before any `tool_search` call in progressive mode. */
export const PROGRESSIVE_CORE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "list_workspaces",
  "list_tasks",
  "start_task",
  "get_task",
  "send_to_user",
  TOOL_SEARCH_NAME,
]);

export const TOOL_SEARCH_DESCRIPTOR: Tool = {
  name: TOOL_SEARCH_NAME,
  title: "Search and load Orvlet MCP tools",
  description:
    "Discover and unlock Orvlet MCP tools for this session, then call them by name. Search by exact name, category, or purpose: tasks & transcripts & background_wait, queue (edit/reorder/promote/drain), projects, issues, pull requests & CI & review guides (pr_ci), visual replies (html_preview/html_render), attachments (prepare/discard/send), secrets (request_secret), models & usage, knowledge search, environment preferences, workflows, and verbatim messages (send_to_user).",
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        minLength: 1,
        maxLength: TOOL_SEARCH_MAX_QUERY_CHARS,
        description: "Exact tool name, category, or keywords describing what you want to do.",
      },
      category: {
        type: "string",
        enum: [...TOOL_SEARCH_CATEGORIES],
        description: "Optional category filter.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: TOOL_SEARCH_MAX_LIMIT,
        default: TOOL_SEARCH_DEFAULT_LIMIT,
        description: "Maximum number of matching tools to return and unlock (1–20, default 10).",
      },
    },
    required: ["query"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};

export const toolSearchInputSchema = z
  .object({
    query: z.string().trim().min(1).max(TOOL_SEARCH_MAX_QUERY_CHARS),
    category: z.enum(TOOL_SEARCH_CATEGORIES).optional(),
    limit: z.number().int().min(1).max(TOOL_SEARCH_MAX_LIMIT).default(TOOL_SEARCH_DEFAULT_LIMIT),
  })
  .strict();

export type ToolSearchInput = z.infer<typeof toolSearchInputSchema>;

interface ToolCatalogMeta {
  category: ToolSearchCategory;
  keywords: readonly string[];
}

const TOOL_METADATA: Readonly<Record<string, ToolCatalogMeta>> = {
  list_workspaces: { category: "projects", keywords: ["workspace", "workspaces", "projects", "folders"] },
  start_task: { category: "tasks", keywords: ["task", "thread", "start", "create", "launch", "run"] },
  send_task: { category: "tasks", keywords: ["task", "thread", "send", "reply", "message", "output_schema"] },
  list_tasks: { category: "tasks", keywords: ["task", "tasks", "threads", "list", "status"] },
  get_task: { category: "tasks", keywords: ["task", "thread", "status", "wait", "result", "pending"] },
  search_tasks: { category: "tasks", keywords: ["task", "thread", "search", "find", "branch", "title"] },
  read_transcript: { category: "tasks", keywords: ["transcript", "history", "messages", "conversation", "read"] },
  interrupt_task: { category: "tasks", keywords: ["interrupt", "stop", "cancel", "abort", "task"] },
  update_task: { category: "tasks", keywords: ["rename", "pin", "archive", "tags", "update", "task"] },
  set_task_config: { category: "tasks", keywords: ["config", "model", "mode", "permission", "reasoning", "task"] },
  move_task: { category: "tasks", keywords: ["move", "transfer", "workspace", "relocate", "task"] },
  read_task_queue: { category: "queue", keywords: ["queue", "queued", "list", "read", "pending"] },
  drain_task_queue: { category: "queue", keywords: ["queue", "drain", "clear", "discard", "send"] },
  edit_task_queue_item: { category: "queue", keywords: ["queue", "queued", "edit", "update", "text", "item"] },
  reorder_task_queue_item: { category: "queue", keywords: ["queue", "queued", "reorder", "move", "order", "item"] },
  promote_task_queue_item_to_steer: {
    category: "queue",
    keywords: ["queue", "queued", "promote", "steer", "join", "now", "item"],
  },
  send_to_user: { category: "messages", keywords: ["message", "markdown", "verbatim", "user", "midturn", "display"] },
  attachment_prepare_upload: {
    category: "attachments",
    keywords: ["attachment", "upload", "stage", "prepare", "file", "image"],
  },
  attachment_discard: { category: "attachments", keywords: ["attachment", "discard", "delete", "cancel", "upload"] },
  send_task_attachments: {
    category: "attachments",
    keywords: ["attachment", "attachments", "send", "file", "image", "upload", "task"],
  },
  list_models: { category: "models_usage", keywords: ["models", "provider", "providers", "llm", "local"] },
  get_usage: { category: "models_usage", keywords: ["usage", "tokens", "cost", "limits", "rate", "quota"] },
  read_project: { category: "projects", keywords: ["project", "workspace", "read", "info"] },
  create_project: { category: "projects", keywords: ["project", "create", "folder", "new"] },
  clone_project: { category: "projects", keywords: ["project", "clone", "git", "repo", "repository"] },
  update_project: { category: "projects", keywords: ["project", "rename", "update"] },
  delete_project: { category: "projects", keywords: ["project", "delete", "remove"] },
  search_knowledge: { category: "knowledge", keywords: ["knowledge", "docs", "rag", "collections", "search", "files"] },
  request_secret: { category: "secrets", keywords: ["secret", "token", "password", "credential", "api", "key", "auth"] },
  html_preview: { category: "visual", keywords: ["html", "preview", "chart", "diagram", "mockup", "visual", "screenshot"] },
  html_render: { category: "visual", keywords: ["html", "render", "chart", "diagram", "mockup", "visual", "inline"] },
  pull_request_read: { category: "pr_ci", keywords: ["pr", "pull", "request", "diff", "checks", "github", "gitlab"] },
  pull_request_list: { category: "pr_ci", keywords: ["pr", "pull", "request", "list", "github", "gitlab"] },
  pull_request_create: { category: "pr_ci", keywords: ["pr", "pull", "request", "create", "open", "push"] },
  pull_request_update: { category: "pr_ci", keywords: ["pr", "pull", "request", "update", "labels", "reviewers", "draft"] },
  pull_request_respond: { category: "pr_ci", keywords: ["pr", "pull", "request", "comment", "reply", "resolve", "thread"] },
  pull_request_review: { category: "pr_ci", keywords: ["pr", "pull", "request", "review", "approve", "changes"] },
  pull_request_merge: { category: "pr_ci", keywords: ["pr", "pull", "request", "merge", "stack", "squash", "rebase"] },
  ci_logs: { category: "pr_ci", keywords: ["ci", "logs", "checks", "actions", "failure", "build", "test"] },
  ci_rerun: { category: "pr_ci", keywords: ["ci", "rerun", "retry", "checks", "actions"] },
  write_pull_request_guides: { category: "pr_ci", keywords: ["pr", "guide", "guides", "review", "tour", "write"] },
  read_pull_request_guide: { category: "pr_ci", keywords: ["pr", "guide", "review", "tour", "read"] },
  link_pull_request: { category: "pr_ci", keywords: ["pr", "link", "attach", "thread"] },
  link_pull_requests: { category: "pr_ci", keywords: ["pr", "link", "batch", "urls"] },
  unlink_pull_request: { category: "pr_ci", keywords: ["pr", "unlink", "detach"] },
  unlink_pull_requests: { category: "pr_ci", keywords: ["pr", "unlink", "state", "merged", "closed"] },
  list_thread_pull_requests: { category: "pr_ci", keywords: ["pr", "list", "thread", "stack", "chains"] },
  watch_pull_request: { category: "pr_ci", keywords: ["pr", "watch", "monitor", "poll"] },
  unwatch_pull_request: { category: "pr_ci", keywords: ["pr", "unwatch", "stop", "monitor"] },
  list_issues: { category: "issues", keywords: ["issue", "issues", "tracker", "github", "gitlab", "linear", "list"] },
  read_issue: { category: "issues", keywords: ["issue", "read", "comments", "tracker", "linear"] },
  create_issue: { category: "issues", keywords: ["issue", "create", "file", "bug", "tracker"] },
  comment_on_issue: { category: "issues", keywords: ["issue", "comment", "reply", "tracker"] },
  set_issue_state: { category: "issues", keywords: ["issue", "state", "close", "reopen", "status"] },
  link_issue: { category: "issues", keywords: ["issue", "link", "thread", "task"] },
  unlink_issue: { category: "issues", keywords: ["issue", "unlink", "detach", "thread"] },
  list_thread_issues: { category: "issues", keywords: ["issue", "issues", "list", "thread", "linked"] },
  background_wait: { category: "tasks", keywords: ["background", "wait", "child", "tasks", "poll", "timeout", "working"] },
  environment_read: { category: "environment", keywords: ["environment", "server", "identity", "preferences", "settings", "read"] },
  environment_preferences_update: {
    category: "environment",
    keywords: ["environment", "preferences", "settings", "update", "worktree", "background", "style"],
  },
  parity_ledger_query: {
    category: "projects",
    keywords: ["parity", "ledger", "gaps", "audit", "roadmap", "status", "query", "rows"],
  },
  parity_ledger_verify_hashes: {
    category: "projects",
    keywords: ["parity", "ledger", "verify", "sha256", "hashes", "audit", "drift", "disk"],
  },
  parity_ledger_append_version: {
    category: "projects",
    keywords: ["parity", "ledger", "append", "version", "update", "assessment", "row"],
  },
  parity_ledger_export: {
    category: "projects",
    keywords: ["parity", "ledger", "export", "html", "bundle", "share", "offline"],
  },
  ld_begin: {
    category: "tasks",
    keywords: ["live", "delivery", "milestone", "begin", "start", "steering"],
  },
  ld_publish: {
    category: "tasks",
    keywords: ["live", "delivery", "milestone", "publish", "ship", "steering"],
  },
  ld_status: {
    category: "tasks",
    keywords: ["live", "delivery", "milestone", "status", "budget", "steering"],
  },
  ld_done: {
    category: "tasks",
    keywords: ["live", "delivery", "milestone", "done", "complete", "finish"],
  },
};

function metadataOf(tool: Tool): ToolCatalogMeta {
  if (tool.name.startsWith("workflow_")) return { category: "workflows", keywords: ["durable", "workflow"] };
  return TOOL_METADATA[tool.name] ?? { category: "tasks", keywords: [] };
}

function scoreTool(tool: Tool, query: string, terms: readonly string[], category?: ToolSearchCategory): number {
  const meta = metadataOf(tool);
  if (category !== undefined && meta.category !== category) return 0;
  const normalizedQuery = query.trim().toLowerCase();
  if (category !== undefined && (normalizedQuery === "*" || normalizedQuery === category)) {
    return 25;
  }
  const name = tool.name.toLowerCase();
  const title = (tool.title ?? "").toLowerCase();
  const description = (tool.description ?? "").toLowerCase();
  let total = 0;
  if (normalizedQuery === name) total += 120;
  for (const term of terms) {
    if (term === name) total += 100;
    else if (term === meta.category) total += 25;
    else if (name.includes(term)) total += 10;
    else if (meta.keywords.some((keyword) => keyword === term)) total += 8;
    else if (meta.keywords.some((keyword) => keyword.includes(term))) total += 4;
    else if (title.includes(term)) total += 3;
    else if (description.includes(term)) total += 1;
  }
  return total;
}

export interface ToolSearchMatch {
  name: string;
  title?: string;
  description?: string;
  category: ToolSearchCategory;
  inputSchema: Tool["inputSchema"];
  annotations?: Tool["annotations"];
}

export interface ToolSearchResult {
  tools: ToolSearchMatch[];
  newly_unlocked: string[];
  total_unlocked: number;
}

/**
 * Session-scoped progressive tool exposure controller.
 * Only ever surfaces tools present in the caller-permitted catalog (respecting `--tools` allowlist,
 * `--subagent` PR-watch hiding, and dynamic capabilities like `search_knowledge`).
 */
export class McpToolExposure {
  private readonly unlocked = new Set<string>();

  isListed(toolName: string): boolean {
    return PROGRESSIVE_CORE_TOOL_NAMES.has(toolName) || this.unlocked.has(toolName);
  }

  listVisible(permittedTools: readonly Tool[]): Tool[] {
    const visible = permittedTools.filter((tool) => this.isListed(tool.name));
    if (!visible.some((tool) => tool.name === TOOL_SEARCH_NAME)) {
      visible.push(TOOL_SEARCH_DESCRIPTOR);
    }
    return visible;
  }

  search(permittedTools: readonly Tool[], input: ToolSearchInput): ToolSearchResult {
    const terms = input.query
      .toLowerCase()
      .split(/[^a-z0-9_]+/u)
      .filter(Boolean);
    const ranked = permittedTools
      .filter((tool) => tool.name !== TOOL_SEARCH_NAME)
      .map((tool) => ({ tool, score: scoreTool(tool, input.query, terms, input.category) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
      .slice(0, input.limit);

    const newlyUnlocked: string[] = [];
    const matches: ToolSearchMatch[] = [];
    for (const { tool } of ranked) {
      if (!PROGRESSIVE_CORE_TOOL_NAMES.has(tool.name) && !this.unlocked.has(tool.name)) {
        this.unlocked.add(tool.name);
        newlyUnlocked.push(tool.name);
      }
      matches.push({
        name: tool.name,
        ...(tool.title !== undefined ? { title: tool.title } : {}),
        ...(tool.description !== undefined ? { description: tool.description } : {}),
        category: metadataOf(tool).category,
        inputSchema: tool.inputSchema,
        ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {}),
      });
    }
    return {
      tools: matches,
      newly_unlocked: newlyUnlocked,
      total_unlocked: this.unlocked.size,
    };
  }
}
