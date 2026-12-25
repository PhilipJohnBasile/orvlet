// Agent PR, CI, Stack-Merge & Review-Guide MCP tool descriptors for `orvlet mcp serve`
// (specs/agent-pr-ci-mcp-tools.md). Stateless stdio adapter over Orvlet's local bridge; every
// mutating PR, review, CI rerun, merge/stack-merge, and watch-start call is gated by Main's
// native confirmation sheet. Subagent callers are refused from watching or unwatching PRs.
import type { Tool } from "@modelcontextprotocol/server";
import {
  PR_CI_CI_LOG_TAIL_LINES_MAX,
  PR_CI_GUIDE_BATCH_MAX,
  PR_CI_LINK_BATCH_MAX,
  PR_CI_LIST_LIMIT_MAX,
  PR_CI_REVIEW_COMMENTS_MAX,
} from "@orvlet/shared/pr-ci-mcp";

export {
  isPrCiToolName,
  prCiInputSchemas,
  runPrCiTool,
  type PrCiToolContext,
  type PrCiToolName,
} from "./pr-ci-tool-schemas.js";

const READ_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
const LOCAL_READ_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const WRITE_ANNOTATIONS = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;

const scopeProps = {
  workspace: { type: "string", description: "Workspace key from list_workspaces. Optional if task_id or default workspace is set." },
  task_id: { type: "string", description: "Orvlet task id (alias: threadId)." },
  threadId: { type: "string", description: "Thread/task id (alias of task_id)." },
} as const;

const prNumberProps = {
  ...scopeProps,
  number: { type: "integer", minimum: 1, description: "Pull request number. Default: current branch's open PR." },
  repository: { type: "string", description: "Optional owner/repo check against the workspace remote." },
} as const;

const prTargetProps = {
  url: { type: "string", description: "Full pull request URL." },
  repository: { type: "string", description: "owner/repo (with number when url is omitted)." },
  number: { type: "integer", minimum: 1, description: "Pull request number." },
  host: { type: "string", description: "Forge hostname. Default: project's host." },
} as const;

export const PR_CI_WATCH_TOOL_NAMES = new Set<string>(["watch_pull_request", "unwatch_pull_request"]);

export const PR_CI_TOOLS: Tool[] = [
  {
    name: "pull_request_read",
    title: "Read pull request",
    description: "Read a PR's compact summary and check counts by default. Pass sections (summary, checks, conversation, diff) and cursor for paginated details.",
    inputSchema: {
      type: "object",
      properties: {
        ...prNumberProps,
        sections: { type: "array", items: { type: "string", enum: ["summary", "checks", "conversation", "diff"] } },
        includeResolved: { type: "boolean", description: "Include resolved review threads in conversation." },
        cursor: { type: "string", description: "Pagination cursor from a previous pull_request_read result." },
      },
      additionalProperties: false,
    },
    annotations: READ_ANNOTATIONS,
  },
  {
    name: "pull_request_list",
    title: "List pull requests",
    description: "List pull requests in the workspace's repository, recently updated first, with optional state, involvement, query, limit, and cursor.",
    inputSchema: {
      type: "object",
      properties: {
        ...scopeProps,
        state: { type: "string", enum: ["open", "closed", "merged", "all"], description: "Default: open." },
        involvement: { type: "string", enum: ["all", "authored", "reviewing"] },
        query: { type: "string", minLength: 1, maxLength: 200 },
        limit: { type: "integer", minimum: 1, maximum: PR_CI_LIST_LIMIT_MAX },
        cursor: { type: "string" },
      },
      additionalProperties: false,
    },
    annotations: READ_ANNOTATIONS,
  },
  {
    name: "pull_request_create",
    title: "Create pull request",
    description: "Push unpushed commits on the current branch, open a PR (or return the existing open PR), and link it to the task. Requires user approval in Orvlet.",
    inputSchema: {
      type: "object",
      properties: {
        ...scopeProps,
        title: { type: "string", minLength: 1, maxLength: 256 },
        body: { type: "string", maxLength: 32_000 },
        base: { type: "string", description: "Target base branch. Default: repository default branch." },
        draft: { type: "boolean" },
      },
      required: ["title", "body"],
      additionalProperties: false,
    },
    annotations: { ...WRITE_ANNOTATIONS, idempotentHint: true },
  },
  {
    name: "pull_request_update",
    title: "Update pull request",
    description: "Edit a PR's title, body, labels, or reviewers, mark ready/draft, or close/reopen it. Requires user approval in Orvlet.",
    inputSchema: {
      type: "object",
      properties: {
        ...prNumberProps,
        title: { type: "string", minLength: 1, maxLength: 256 },
        body: { type: "string", maxLength: 32_000 },
        ready: { type: "boolean", description: "true marks ready for review; false converts back to draft." },
        state: { type: "string", enum: ["open", "closed"] },
        addLabels: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 25 },
        removeLabels: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 25 },
        requestReviewers: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 15, description: "Logins or org/team." },
      },
      additionalProperties: false,
    },
    annotations: { ...WRITE_ANNOTATIONS, idempotentHint: true },
  },
  {
    name: "pull_request_respond",
    title: "Respond on pull request",
    description: "Reply to, resolve, or reopen a review thread, or post a PR comment when reviewThreadId is omitted. Requires user approval in Orvlet.",
    inputSchema: {
      type: "object",
      properties: {
        ...prNumberProps,
        reviewThreadId: { type: "string" },
        body: { type: "string", minLength: 1, maxLength: 32_000 },
        resolved: { type: "boolean" },
      },
      additionalProperties: false,
    },
    annotations: WRITE_ANNOTATIONS,
  },
  {
    name: "pull_request_review",
    title: "Submit pull request review",
    description: "Submit an approve, request-changes, or comment review with optional diff-validated line comments. Requires user approval in Orvlet.",
    inputSchema: {
      type: "object",
      properties: {
        ...prNumberProps,
        verdict: { type: "string", enum: ["comment", "approve", "request-changes"] },
        body: { type: "string", maxLength: 32_000 },
        comments: {
          type: "array",
          maxItems: PR_CI_REVIEW_COMMENTS_MAX,
          items: {
            type: "object",
            properties: {
              path: { type: "string" },
              line: { type: "integer", minimum: 1 },
              startLine: { type: "integer", minimum: 1 },
              side: { type: "string", enum: ["new", "old"] },
              body: { type: "string", minLength: 1 },
            },
            required: ["path", "line", "body"],
            additionalProperties: false,
          },
        },
      },
      required: ["verdict"],
      additionalProperties: false,
    },
    annotations: WRITE_ANNOTATIONS,
  },
  {
    name: "pull_request_merge",
    title: "Merge pull request",
    description: "Merge a PR (or a GitHub stack with stack: true, or enable auto-merge with auto: true). Requires expectedHeadSha (exact or unambiguous abbreviated SHA >= 7 hex) and user approval in Orvlet. Combine stack and auto to enable native GitHub stack auto-merge.",
    inputSchema: {
      type: "object",
      properties: {
        ...prNumberProps,
        expectedHeadSha: { type: "string", minLength: 7, maxLength: 64, description: "Full or unambiguous abbreviated head commit SHA from pull_request_read." },
        method: { type: "string", enum: ["merge", "squash", "rebase"] },
        auto: { type: "boolean", description: "Enable GitHub auto-merge when required checks pass." },
        stack: { type: "boolean", description: "Merge this PR and every open stack layer below it bottom-up, then rebase layers above. With auto: true, schedules native GitHub stack auto-merge." },
      },
      required: ["expectedHeadSha"],
      additionalProperties: false,
    },
    annotations: { ...WRITE_ANNOTATIONS, destructiveHint: true },
  },
  {
    name: "ci_logs",
    title: "Read CI check logs",
    description: "Read the bounded tail of a PR's failing check logs, or one named check's logs (default 200 lines, max 2000).",
    inputSchema: {
      type: "object",
      properties: {
        ...prNumberProps,
        check: { type: "string", description: "Optional check name to inspect." },
        tailLines: { type: "integer", minimum: 1, maximum: PR_CI_CI_LOG_TAIL_LINES_MAX, description: "Default: 200." },
      },
      additionalProperties: false,
    },
    annotations: READ_ANNOTATIONS,
  },
  {
    name: "ci_rerun",
    title: "Re-run CI checks",
    description: "Re-run a PR's failing GitHub Actions checks, or one named check. Requires user approval in Orvlet.",
    inputSchema: {
      type: "object",
      properties: {
        ...prNumberProps,
        check: { type: "string", description: "Optional check name to re-run." },
      },
      additionalProperties: false,
    },
    annotations: WRITE_ANNOTATIONS,
  },
  {
    name: "write_pull_request_guides",
    title: "Write pull request review guides",
    description: "Start local AI review-guide runs for up to 20 PRs in temporary hook-disabled checkouts. Joins any in-flight run for the same head commit SHA.",
    inputSchema: {
      type: "object",
      properties: {
        ...scopeProps,
        pullRequests: {
          type: "array",
          minItems: 1,
          maxItems: PR_CI_GUIDE_BATCH_MAX,
          items: { type: "object", properties: prTargetProps, additionalProperties: false },
        },
        instructions: { type: "string", maxLength: 4_000 },
      },
      required: ["pullRequests"],
      additionalProperties: false,
    },
    annotations: WRITE_ANNOTATIONS,
  },
  {
    name: "read_pull_request_guide",
    title: "Read pull request review guide",
    description: "Read a PR's stored review guide, active/failed run state, currentHeadSha, and stale flag. Never starts a run.",
    inputSchema: {
      type: "object",
      properties: { ...scopeProps, ...prTargetProps },
      additionalProperties: false,
    },
    annotations: READ_ANNOTATIONS,
  },
  {
    name: "link_pull_request",
    title: "Link pull request to task",
    description: "Link a pull request to a task. Idempotent when already linked.",
    inputSchema: {
      type: "object",
      properties: { ...scopeProps, ...prTargetProps },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "link_pull_requests",
    title: "Link multiple pull requests to task",
    description: "Batch-link up to 20 pull request URLs to a task; non-PR URLs are reported in invalidUrls.",
    inputSchema: {
      type: "object",
      properties: {
        ...scopeProps,
        urls: { type: "array", minItems: 1, maxItems: PR_CI_LINK_BATCH_MAX, items: { type: "string" } },
      },
      required: ["urls"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "unlink_pull_request",
    title: "Unlink pull request from task",
    description: "Remove a PR link from a task. Succeeds with wasLinked=false when not linked.",
    inputSchema: {
      type: "object",
      properties: { ...scopeProps, ...prTargetProps },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "unlink_pull_requests",
    title: "Unlink pull requests by state",
    description: "Unlink all PRs on a task whose last known state is in states (open, closed, merged).",
    inputSchema: {
      type: "object",
      properties: {
        ...scopeProps,
        states: { type: "array", minItems: 1, maxItems: 3, items: { type: "string", enum: ["open", "closed", "merged"] } },
      },
      required: ["states"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "list_thread_pull_requests",
    title: "List task pull requests",
    description: "List a task's linked pull requests with watching state and derived stack chains in bottom-to-top order.",
    inputSchema: {
      type: "object",
      properties: {
        ...scopeProps,
        states: { type: "array", maxItems: 3, items: { type: "string", enum: ["open", "closed", "merged"] } },
        cursor: { type: "string" },
      },
      additionalProperties: false,
    },
    annotations: LOCAL_READ_ANNOTATIONS,
  },
  {
    name: "watch_pull_request",
    title: "Watch pull request",
    description: "Start watching an open PR for a task (linking it if needed). Refused for subagents. Requires user approval in Orvlet.",
    inputSchema: {
      type: "object",
      properties: {
        ...scopeProps,
        ...prTargetProps,
        until: { type: "string", enum: ["checks", "merged"] },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "unwatch_pull_request",
    title: "Stop watching pull request",
    description: "Stop watching a PR for a task while keeping it linked. Refused for subagents.",
    inputSchema: {
      type: "object",
      properties: { ...scopeProps, ...prTargetProps },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

export function filterPrCiTools(isSubagent = false): Tool[] {
  return isSubagent ? PR_CI_TOOLS.filter((tool) => !PR_CI_WATCH_TOOL_NAMES.has(tool.name)) : PR_CI_TOOLS;
}
