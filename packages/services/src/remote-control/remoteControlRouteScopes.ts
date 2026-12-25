/**
 * Deny-by-default scope policy table for every authenticated `/api/v1/*` route
 * (specs/remote-control.md, "Scoped grants and peer environments").
 *
 * Every route handler under `/api/v1/*` (except unauthenticated `POST /api/v1/pair`) must have an
 * explicit entry here. Any unmapped `(method, path)` returns `{ kind: "unmapped" }` and is rejected
 * before reaching any handler so newly added routes cannot silently bypass scope enforcement.
 */
import type { EnvironmentScope } from "@orvlet/shared/peer-environments";

export type ApiRouteScopePolicy =
  | { kind: "authenticated" }
  | { kind: "scopes"; scopes: readonly EnvironmentScope[] }
  | { kind: "unmapped" };

interface ApiRouteScopeRule {
  methods: readonly string[] | "*";
  match: (path: string) => boolean;
  policy: Exclude<ApiRouteScopePolicy, { kind: "unmapped" }>;
}

const UUID = "[0-9a-f-]{36}";
const STREAM_ID = "[0-9a-f-]{8,64}";
const PULL_REQUEST_KEY = "[0-9A-Za-z._:~-]{1,160}";
const ARTIFACT_ID = "[0-9A-Za-z-]{1,64}";
const TASK_ID = "[^/]{1,512}";

const UPLOAD_ITEM_RE = new RegExp(`^uploads/${UUID}$`, "u");
const PULL_REQUEST_ITEM_RE = new RegExp(`^pull-requests/${PULL_REQUEST_KEY}$`, "u");
const ARTIFACT_ITEM_RE = new RegExp(`^artifacts/${ARTIFACT_ID}$`, "u");
const ARTIFACT_SUGGESTIONS_RE = new RegExp(`^artifacts/${ARTIFACT_ID}/suggestions$`, "u");
const TASK_ITEM_RE = new RegExp(`^tasks/${TASK_ID}$`, "u");
const TASK_ACTIONS_RE = new RegExp(`^tasks/${TASK_ID}/actions$`, "u");
const BROWSER_TAB_ITEM_RE = new RegExp(`^browser/tabs/${UUID}$`, "u");
const BROWSER_TAB_FRAME_RE = new RegExp(`^browser/tabs/${UUID}/frame$`, "u");
const BROWSER_TAB_CONTROL_OR_INPUT_RE = new RegExp(`^browser/tabs/${UUID}/(?:control|input)$`, "u");
const BROWSER_PICKER_RE = new RegExp(`^browser/pickers/${UUID}$`, "u");
const BROWSER_DOWNLOAD_RE = new RegExp(`^browser/downloads/${UUID}$`, "u");
const PHONE_STREAM_RE = new RegExp(`^phone/(?:devices|browser)/streams/${STREAM_ID}(?:/frame)?$`, "u");
const PHONE_SCHEDULE_ITEM_RE = /^phone\/schedules\/[A-Za-z0-9._:-]{1,128}$/u;
const PHONE_WS_COMMENT_ITEM_RE = new RegExp(`^phone/ws/review/comments/${UUID}$`, "u");
const PHONE_WS_PULL_MUTATION_RE = /^phone\/ws\/pulls\/\d{1,8}\/(?:edit|merge)$/u;
const PHONE_WS_PULL_VIEW_RE = /^phone\/ws\/pulls\/\d{1,8}$/u;
const PHONE_WS_TERMINAL_OUTPUT_RE = new RegExp(`^phone/ws/terminals/${UUID}/output$`, "u");
const PHONE_WS_TERMINAL_INPUT_RE = new RegExp(`^phone/ws/terminals/${UUID}/input$`, "u");
const PHONE_WS_TERMINAL_ITEM_RE = new RegExp(`^phone/ws/terminals/${UUID}$`, "u");

const PHONE_WS_READ_PATHS = new Set([
  "phone/ws/projects",
  "phone/ws/files",
  "phone/ws/file",
  "phone/ws/raw",
  "phone/ws/git/status",
  "phone/ws/git/branches",
  "phone/ws/review/diff",
  "phone/ws/review/comments",
  "phone/ws/pulls",
]);

const API_ROUTE_SCOPE_RULES: readonly ApiRouteScopeRule[] = [
  // Authenticated device self-service (no additional scope beyond a valid paired token).
  { methods: ["GET"], match: (path) => path === "session", policy: { kind: "authenticated" } },
  { methods: ["POST"], match: (path) => path === "session/renew", policy: { kind: "authenticated" } },
  { methods: ["POST"], match: (path) => path === "session/dpop/rotate", policy: { kind: "authenticated" } },
  { methods: ["POST"], match: (path) => path === "signout", policy: { kind: "authenticated" } },

  // Task reads, start options and read-only provider limits (row 3163).
  {
    methods: ["GET"],
    match: (path) => path === "tasks" || path === "start-options" || path === "limits" || TASK_ITEM_RE.test(path),
    policy: { kind: "scopes", scopes: ["orchestration:read"] },
  },
  // Offline pull requests (read-only, row 3051).
  {
    methods: ["GET"],
    match: (path) => path === "pull-requests" || PULL_REQUEST_ITEM_RE.test(path),
    policy: { kind: "scopes", scopes: ["orchestration:read"] },
  },
  // Shared artifacts (row 1364): read needs orchestration:read; suggesting changes is mutating (orchestration:operate).
  {
    methods: ["GET"],
    match: (path) => path === "artifacts" || ARTIFACT_ITEM_RE.test(path),
    policy: { kind: "scopes", scopes: ["orchestration:read"] },
  },
  {
    methods: ["POST"],
    match: (path) => ARTIFACT_SUGGESTIONS_RE.test(path),
    policy: { kind: "scopes", scopes: ["orchestration:operate"] },
  },

  // Task mutations & resumable uploads (row 2683).
  {
    methods: ["POST"],
    match: (path) => path === "tasks" || TASK_ACTIONS_RE.test(path) || path === "uploads",
    policy: { kind: "scopes", scopes: ["orchestration:operate"] },
  },
  {
    methods: ["GET", "PATCH", "DELETE"],
    match: (path) => UPLOAD_ITEM_RE.test(path),
    policy: { kind: "scopes", scopes: ["orchestration:operate"] },
  },

  // Peer environment endpoints (specs/peer-environments.md).
  {
    methods: ["GET"],
    match: (path) => path === "resources" || path === "source-control/status" || path === "peer/threads" || path === "peer/links",
    policy: { kind: "scopes", scopes: ["orchestration:read"] },
  },
  // Transitive pairing code broker: entry requires read + operate; handler strictly enforces active full link + policy ceiling.
  {
    methods: ["POST"],
    match: (path) => path === "peer/pairing-broker",
    policy: { kind: "scopes", scopes: ["orchestration:read", "orchestration:operate"] },
  },
  {
    methods: ["GET"],
    match: (path) => path === "usage",
    policy: { kind: "scopes", scopes: ["diagnostics:read"] },
  },
  // Routed source control: entry requires orchestration:read; mutating ops (e.g. pr-comment) also require
  // source-control:write after schema parse and are re-verified server-side against link policy.
  {
    methods: ["POST"],
    match: (path) => path === "source-control",
    policy: { kind: "scopes", scopes: ["orchestration:read"] },
  },

  // Dictation (row 3157).
  { methods: ["GET"], match: (path) => path === "dictation", policy: { kind: "scopes", scopes: ["orchestration:read"] } },
  {
    methods: ["POST"],
    match: (path) => path === "dictation",
    policy: { kind: "scopes", scopes: ["orchestration:read", "orchestration:operate"] },
  },

  // View-only simulator and browser-preview streams (rows 3162, 3056).
  {
    methods: ["GET"],
    match: (path) => path === "phone/devices" || path === "phone/browser/tabs",
    policy: { kind: "scopes", scopes: ["orchestration:read"] },
  },
  {
    methods: ["POST"],
    match: (path) => path === "phone/devices/streams" || path === "phone/browser/streams",
    policy: { kind: "scopes", scopes: ["orchestration:read"] },
  },
  // Stream resource paths allow all methods past the scope gate so view-only handlers return 405 to authorized callers.
  { methods: "*", match: (path) => PHONE_STREAM_RE.test(path), policy: { kind: "scopes", scopes: ["orchestration:read"] } },

  // Opt-in Workspace page (row 3218); per-device switch and subroute checks also run in gateAdvanced.
  {
    methods: ["GET"],
    match: (path) => PHONE_WS_READ_PATHS.has(path) || PHONE_WS_PULL_VIEW_RE.test(path),
    policy: { kind: "scopes", scopes: ["orchestration:read", "filesystem:read"] },
  },
  {
    methods: ["POST"],
    match: (path) =>
      path === "phone/ws/review/comments" ||
      path === "phone/ws/git/commit" ||
      path === "phone/ws/git/switch" ||
      PHONE_WS_PULL_MUTATION_RE.test(path),
    policy: { kind: "scopes", scopes: ["orchestration:read", "filesystem:read", "source-control:write"] },
  },
  {
    methods: ["DELETE"],
    match: (path) => PHONE_WS_COMMENT_ITEM_RE.test(path),
    policy: { kind: "scopes", scopes: ["orchestration:read", "filesystem:read", "source-control:write"] },
  },
  {
    methods: ["POST"],
    match: (path) => path === "phone/ws/terminals",
    policy: { kind: "scopes", scopes: ["orchestration:read", "filesystem:read", "terminal:read", "terminal:operate"] },
  },
  {
    methods: ["GET"],
    match: (path) => PHONE_WS_TERMINAL_OUTPUT_RE.test(path),
    policy: { kind: "scopes", scopes: ["orchestration:read", "filesystem:read", "terminal:read"] },
  },
  {
    methods: ["POST"],
    match: (path) => PHONE_WS_TERMINAL_INPUT_RE.test(path),
    policy: { kind: "scopes", scopes: ["orchestration:read", "filesystem:read", "terminal:operate"] },
  },
  {
    methods: ["DELETE"],
    match: (path) => PHONE_WS_TERMINAL_ITEM_RE.test(path),
    policy: { kind: "scopes", scopes: ["orchestration:read", "filesystem:read"] },
  },

  // Opt-in Scheduled tasks page (row 3219).
  {
    methods: ["GET", "POST"],
    match: (path) => path === "phone/schedules",
    policy: { kind: "scopes", scopes: ["orchestration:read", "orchestration:operate"] },
  },
  {
    methods: ["POST", "DELETE"],
    match: (path) => PHONE_SCHEDULE_ITEM_RE.test(path),
    policy: { kind: "scopes", scopes: ["orchestration:read", "orchestration:operate"] },
  },

  // Opt-in Settings & diagnostics page (row 3220).
  {
    methods: ["GET", "POST"],
    match: (path) => path === "phone/settings",
    policy: { kind: "scopes", scopes: ["orchestration:read", "settings:write"] },
  },
  {
    methods: ["GET"],
    match: (path) => path === "phone/diagnostics",
    policy: { kind: "scopes", scopes: ["orchestration:read", "settings:write"] },
  },

  // Environment-owned host browser tabs (row 3028).
  {
    methods: ["GET"],
    match: (path) => path === "browser/tabs" || BROWSER_TAB_FRAME_RE.test(path),
    policy: { kind: "scopes", scopes: ["orchestration:read"] },
  },
  {
    methods: ["POST"],
    match: (path) => path === "browser/tabs" || BROWSER_TAB_CONTROL_OR_INPUT_RE.test(path),
    policy: { kind: "scopes", scopes: ["orchestration:read", "orchestration:operate"] },
  },
  {
    methods: ["DELETE"],
    match: (path) => BROWSER_TAB_ITEM_RE.test(path),
    policy: { kind: "scopes", scopes: ["orchestration:read", "orchestration:operate"] },
  },

  // Browser controlling-device channel (row 3055).
  {
    methods: ["GET"],
    match: (path) => path === "browser/events" || BROWSER_DOWNLOAD_RE.test(path),
    policy: { kind: "scopes", scopes: ["orchestration:operate"] },
  },
  {
    methods: ["POST"],
    match: (path) => BROWSER_PICKER_RE.test(path),
    policy: { kind: "scopes", scopes: ["orchestration:operate"] },
  },
  {
    methods: ["DELETE"],
    match: (path) => BROWSER_DOWNLOAD_RE.test(path),
    policy: { kind: "scopes", scopes: ["orchestration:operate"] },
  },
];

/** Resolves the explicit scope policy for an authenticated `/api/v1/` route; unmapped routes fail closed. */
export function resolveApiRouteScopePolicy(method: string, path: string): ApiRouteScopePolicy {
  const upperMethod = method.toUpperCase();
  for (const rule of API_ROUTE_SCOPE_RULES) {
    if (rule.methods !== "*" && !rule.methods.includes(upperMethod)) continue;
    if (rule.match(path)) return rule.policy;
  }
  return { kind: "unmapped" };
}
