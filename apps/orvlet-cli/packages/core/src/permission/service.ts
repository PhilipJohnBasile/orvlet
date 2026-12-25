import type {
  PermissionRuleValue,
  PermissionRuleset,
  PermissionUpdate,
  RiskLevel,
} from "@orvlet/contracts";
import type { TurnSandboxGrants } from "@orvlet/shared/command-sandbox-escalation";
import { applyPermissionUpdates } from "../tool/executor/permission-rules.js";
import {
  NODE_REPL_JS_TOOL_NAME,
  browserSiteOriginOf,
  readNodeReplCellCode,
  resolveBrowserSiteCandidate,
} from "./browser-site-cell.js";
import type { ToolPermissionRulePolicy } from "../tool/types.js";
import {
  type PermissionContext,
  type PermissionToolCapability,
  type PermissionDecisionResult,
  type PermissionConfig,
  defaultPermissionConfig,
} from "./permission-evaluation-contract.js";
import { checkPermission } from "./permission-evaluation.js";
import { OUTBOUND_SECRET_RULE_ID, outboundSecretFinding, outboundSecretReason } from "./outbound-secret.js";
import { getRiskLevel } from "./permission-capability-evaluation.js";

/** The in-memory grants of one task (see `PermissionService.exportSessionGrants`). */
export interface SessionGrantSnapshot {
  sessionRules: PermissionRuleset;
  browserSites: string[];
}

const GRANT_CARRY_LIMIT = 64;
const grantCarry = new Map<string, SessionGrantSnapshot>();

/** Remembers a closing task's grants, in memory only, so a resume in this process can restore them. */
export function rememberSessionGrants(sessionId: string, snapshot: SessionGrantSnapshot): void {
  grantCarry.delete(sessionId);
  const empty = !snapshot.browserSites.length && !Object.values(snapshot.sessionRules).some((value) => Array.isArray(value) && value.length > 0);
  if (empty) return;
  grantCarry.set(sessionId, snapshot);
  while (grantCarry.size > GRANT_CARRY_LIMIT) {
    const oldest = grantCarry.keys().next().value;
    if (oldest === undefined) break;
    grantCarry.delete(oldest);
  }
}

/** The remembered grants of a task, removed from the store; undefined when there are none. */
export function takeSessionGrants(sessionId: string): SessionGrantSnapshot | undefined {
  const snapshot = grantCarry.get(sessionId);
  grantCarry.delete(sessionId);
  return snapshot;
}

export class PermissionService {
  /**
   * Session allow rules (Always allow in this session). An instance belongs to one
   * app/session; restart, cold recovery and /new create a fresh empty instance.
   * Only the alwaysAsk gate uses these rules; ordinary tool-mode semantics do not.
   */
  private sessionRules: PermissionRuleset = { version: 1 };

  constructor(
    private config: PermissionConfig = defaultPermissionConfig,
    /** The clock timed grants expire by (a test seam). */
    private readonly clock: () => number = Date.now,
  ) {}

  /**
   * Per-task site grants ("Allow browser steps on <host> in this task"), keyed by http(s) origin.
   * In memory only, like sessionRules; they never become project rules.
   */
  private browserSiteGrants = new Set<string>();

  /**
   * The grants this task holds in memory (Always allow in this session, network and MCP approvals and
   * per-task browser sites), for a task that is unloaded and later resumed in the same process
   * (specs/queue-to-unloaded-thread.md). Timed grants are left out: they end by themselves.
   */
  exportSessionGrants(): SessionGrantSnapshot {
    return { sessionRules: this.sessionRules, browserSites: [...this.browserSiteGrants] };
  }

  /** Restores grants exported by an earlier instance of the same task. */
  importSessionGrants(snapshot: SessionGrantSnapshot): void {
    const updates: PermissionUpdate[] = [];
    for (const behavior of ["allow", "ask", "deny"] as const) {
      const rules = snapshot.sessionRules[behavior];
      if (Array.isArray(rules) && rules.length > 0) updates.push({ type: "addRules", behavior, rules } as PermissionUpdate);
    }
    this.sessionRules = applyPermissionUpdates(this.sessionRules, updates);
    for (const origin of snapshot.browserSites) this.browserSiteGrants.add(origin);
  }

  grantSessionPermission(updates: PermissionUpdate[]): void {
    this.sessionRules = applyPermissionUpdates(this.sessionRules, updates);
  }

  /**
   * Allow rules that end by themselves (row 1936): Computer Use app approvals in a session started
   * from a paired phone last `ttlMs`, then the app asks again. In memory only; `now` is a test seam.
   */
  private timedGrants: Array<{ updates: PermissionUpdate[]; expiresAt: number }> = [];

  grantTimedSessionPermission(updates: PermissionUpdate[], ttlMs: number, now: number = this.clock()): void {
    this.timedGrants = [...this.timedGrants.filter((grant) => grant.expiresAt > now), { updates, expiresAt: now + ttlMs }];
  }

  /** The session rules now: the permanent ones plus every timed grant that has not expired. */
  private currentSessionRules(now: number = this.clock()): PermissionRuleset {
    const active = this.timedGrants.filter((grant) => grant.expiresAt > now);
    if (active.length !== this.timedGrants.length) this.timedGrants = active;
    return active.reduce((rules, grant) => applyPermissionUpdates(rules, grant.updates), this.sessionRules);
  }

  /** This task's in-memory allow rules for one tool name (e.g. `ExternalDirectory` task grants). */
  sessionAllowRules(toolName: string): PermissionRuleValue[] {
    const allow = this.sessionRules.allow;
    return Array.isArray(allow) ? allow.filter((rule) => rule.toolName === toolName) : [];
  }

  /**
   * Sandbox access the user granted through RequestPermissions (specs/request-permissions-tool.md).
   * In memory only and bound to one turn: a grant for an earlier turn is never returned.
   */
  private turnSandbox?: { turnId: string; writableFolders: string[]; networkHosts: string[] };

  /** Adds the user's grants to this turn's (a new turn starts empty). */
  grantTurnSandbox(turnId: string, grants: TurnSandboxGrants): void {
    const current = this.turnSandbox?.turnId === turnId ? this.turnSandbox : undefined;
    this.turnSandbox = {
      turnId,
      writableFolders: [...new Set([...(current?.writableFolders ?? []), ...grants.writableFolders])],
      networkHosts: [...new Set([...(current?.networkHosts ?? []), ...grants.networkHosts])],
    };
  }

  /** The grants of `turnId`, or undefined when that turn has none. */
  turnSandboxGrants(turnId: string | undefined): TurnSandboxGrants | undefined {
    if (!turnId || this.turnSandbox?.turnId !== turnId) return undefined;
    return { writableFolders: this.turnSandbox.writableFolders, networkHosts: this.turnSandbox.networkHosts };
  }

  /** Records an explicit user choice to allow browser-only steps on `origin` in this task. */
  grantBrowserSite(origin: string): boolean {
    const normalized = browserSiteOriginOf(origin);
    if (!normalized) return false;
    this.browserSiteGrants.add(normalized);
    return true;
  }

  /**
   * The origin a "Allow browser steps on <host> in this task" option would cover for this ask, or
   * undefined when the option must not be offered. Only node_repl `js` cells in build/edit mode
   * that the analyzer proves browser-only on one http(s) origin qualify.
   */
  browserSiteOptionOrigin(context: PermissionContext): string | undefined {
    if (!this.isBrowserSiteMode(context)) return undefined;
    const code = readNodeReplCellCode(context.input);
    return code ? resolveBrowserSiteCandidate(code, context.browserTabOrigin) : undefined;
  }

  private isBrowserSiteMode(context: PermissionContext): boolean {
    if (context.toolName !== NODE_REPL_JS_TOOL_NAME) return false;
    if (context.mode !== "build" && context.mode !== "edit") return false;
    return !(context.planEnabled ?? false);
  }

  private matchBrowserSiteGrant(context: PermissionContext): string | undefined {
    if (this.browserSiteGrants.size === 0 && !context.browserSiteAlwaysAllowed) return undefined;
    const origin = this.browserSiteOptionOrigin(context);
    if (!origin) return undefined;
    return this.browserSiteGrants.has(origin) || context.browserSiteAlwaysAllowed?.(origin) === true ? origin : undefined;
  }


  checkPermission(
    context: PermissionContext,
    toolCapability?: PermissionToolCapability,
    projectRules?: PermissionRuleset | null,
    rulePolicy?: ToolPermissionRulePolicy,
  ): PermissionDecisionResult {
    const decision = checkPermission({
      config: this.config,
      sessionRules: this.currentSessionRules(),
      matchBrowserSiteGrant: (candidate) => this.matchBrowserSiteGrant(candidate),
    }, context, toolCapability, projectRules, rulePolicy);
    if (decision.decision === "deny") return decision;
    // A secret-shaped value in an outbound request asks in every mode (specs/tool-approvals.md).
    const finding = outboundSecretFinding(context.toolName, context.input);
    if (!finding) return decision;
    return {
      ...decision,
      decision: "ask",
      allowed: false,
      escalated: true,
      reason: outboundSecretReason(finding),
      ruleId: OUTBOUND_SECRET_RULE_ID,
      alwaysAsk: true,
    };
  }

  requiresApproval(context: PermissionContext, toolCapability?: PermissionToolCapability): boolean {
    const decision = this.checkPermission(context, toolCapability);
    return decision.decision === "ask";
  }

  getRiskLevel(toolName: string, toolCapability?: PermissionToolCapability): RiskLevel {
    return getRiskLevel({
      config: this.config,
      sessionRules: this.currentSessionRules(),
      matchBrowserSiteGrant: (candidate) => this.matchBrowserSiteGrant(candidate),
    }, toolName, toolCapability);
  }
}
export { BROWSER_SITE_GRANT_RULE_ID } from "./permission-evaluation-contract.js";
export { browserSiteGrantReason } from "./permission-evaluation-contract.js";
export type { PermissionContext } from "./permission-evaluation-contract.js";
export type { PermissionToolCapability } from "./permission-evaluation-contract.js";
export { COMMAND_SANDBOX_ESCAPE_RULE_ID } from "./permission-evaluation-contract.js";
export type { PermissionBehavior } from "./permission-evaluation-contract.js";
export type { PermissionDecisionResult } from "./permission-evaluation-contract.js";
export type { PermissionConfig } from "./permission-evaluation-contract.js";
export { defaultPermissionConfig } from "./permission-evaluation-contract.js";
