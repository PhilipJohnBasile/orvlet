// Placement, usage and routed pull requests across saved environments (rows 3025, 3065, 3068, 3052).
// Read-only questions the Settings page and the composer ask; none changes a saved environment.
import {
  aggregateUsage,
  choosePlacement,
  keepDraftPlacement,
  LOCAL_PLACEMENT_ID,
  mayRetryElsewhere,
  peerEnvironmentsQuerySchema,
  canEditGroupedSettings,
  type EnvironmentUsageReport,
  type ProjectGroupView,
  type PeerEnvironmentsQueryResult,
  type PeerPlacementRow,
  type PeerResourceReport,
  type PeerTransitiveEdge,
  type PeerUsageAnswer,
  type PlacementDecision,
  type PlacementPreference,
  type RemoteThreadsReadOnlyResult,
  type SourceControlAnswer,
  type SourceControlDeniedCode,
  type SourceControlOutcome,
  type SourceControlShareLevel,
} from "@orvlet/shared/peer-environments";
import type { PinnedResponse } from "./peerRoutes.js";

export interface InsightsContext {
  file(): { localPlacement: PlacementPreference; autoBalance: boolean; groupLabels: Record<string, string> };
  /** Names of the projects open on this Mac. */
  localProjectNames?: () => Promise<string[]>;
  /** Saved environments, with whether each has a route in use. */
  environments(): Array<{ stored: { id: string; name: string; placement: PlacementPreference; sourceControl: SourceControlShareLevel }; connected: boolean }>;
  call(environmentId: string, input: { method: "GET" | "POST"; path: string; body?: unknown; timeoutMs?: number }): Promise<PinnedResponse>;
  localResources?: () => PeerResourceReport;
  localUsage?: () => Promise<PeerUsageAnswer>;
  delegations(): import("@orvlet/shared/peer-environments").DelegationRecord[];
  topologyLinks?: () => Promise<PeerTransitiveEdge[]>;
  remoteThreads?: (environmentId: string) => Promise<RemoteThreadsReadOnlyResult>;
}

export class PeerInsights {
  constructor(private readonly ctx: InsightsContext) {}

  private readonly drafts = new Map<string, { environmentId: string; source: "auto" | "manual" }>();

  /**
   * Grouped checkouts (row 3063): a project name open on this Mac and on at least one other machine, or on two or more
   * other machines. This client's grant on each machine comes from that machine's own session answer; this Mac always
   * counts as holding every permission. Editing the group's shared label needs `orchestration:operate` on every member.
   */
  async projectGroups(): Promise<ProjectGroupView[]> {
    const byName = new Map<string, { project: string; members: Array<{ environmentId: string; name: string; scopes: string[] }> }>();
    const add = (project: string, member: { environmentId: string; name: string; scopes: string[] }) => {
      const key = project.trim().toLowerCase();
      if (!key) return;
      const group = byName.get(key) ?? { project: project.trim(), members: [] };
      if (!group.members.some((existing) => existing.environmentId === member.environmentId)) group.members.push(member);
      byName.set(key, group);
    };
    for (const name of (await this.ctx.localProjectNames?.().catch(() => [])) ?? []) add(name, { environmentId: LOCAL_PLACEMENT_ID, name: "This Mac", scopes: ["orchestration:operate"] });
    await Promise.all(
      this.ctx.environments().map(async (live) => {
        if (!live.connected) return;
        const [options, session] = await Promise.all([
          this.ctx.call(live.stored.id, { method: "GET", path: "/api/v1/start-options", timeoutMs: 4000 }),
          this.ctx.call(live.stored.id, { method: "GET", path: "/api/v1/session", timeoutMs: 4000 }),
        ]);
        if (!options.ok || options.status !== 200) return;
        const projects = (options.body as { projects?: Array<{ name?: unknown }> } | null)?.projects ?? [];
        const scopes = session.ok && session.status === 200 ? (((session.body as { grant?: { scopes?: unknown } } | null)?.grant?.scopes as string[] | undefined) ?? []) : [];
        for (const project of projects) if (typeof project.name === "string") add(project.name, { environmentId: live.stored.id, name: live.stored.name, scopes: Array.isArray(scopes) ? scopes.filter((scope) => typeof scope === "string") : [] });
      }),
    );
    const labels = this.ctx.file().groupLabels;
    return [...byName.entries()]
      .filter(([, group]) => group.members.length >= 2)
      .map(([key, group]) => {
        const lacking = group.members.filter((member) => !member.scopes.includes("orchestration:operate")).map((member) => member.name);
        const canEdit = canEditGroupedSettings(group.members.map((member) => member.scopes));
        return {
          project: group.project,
          label: labels[key] ?? null,
          members: group.members.map((member) => ({ environmentId: member.environmentId, name: member.name, canOperate: member.scopes.includes("orchestration:operate") })),
          canEdit,
          ...(canEdit ? {} : { reason: `Needs the orchestration:operate permission on every machine in the group; missing on ${lacking.join(", ")}.` }),
        };
      })
      .sort((a, b) => a.project.localeCompare(b.project));
  }

  private async placementRows(): Promise<PeerPlacementRow[]> {
    const local = this.ctx.localResources?.() ?? { name: "This Mac", cpuLoad: null, memoryUsed: null };
    const rows: PeerPlacementRow[] = [
      { environmentId: LOCAL_PLACEMENT_ID, name: "This Mac", preference: this.ctx.file().localPlacement, cpuLoad: local.cpuLoad, memoryUsed: local.memoryUsed, reachable: true },
    ];
    await Promise.all(
      this.ctx.environments().map(async (live) => {
        const row: PeerPlacementRow = { environmentId: live.stored.id, name: live.stored.name, preference: live.stored.placement, cpuLoad: null, memoryUsed: null, reachable: false };
        rows.push(row);
        if (!live.connected) return;
        const answer = await this.ctx.call(live.stored.id, { method: "GET", path: "/api/v1/resources", timeoutMs: 3000 });
        if (!answer.ok || answer.status !== 200) return;
        const body = answer.body as Partial<PeerResourceReport> | null;
        if (typeof body?.cpuLoad === "number" && typeof body.memoryUsed === "number") {
          row.cpuLoad = body.cpuLoad;
          row.memoryUsed = body.memoryUsed;
        }
        row.reachable = true;
      }),
    );
    return rows;
  }

  private decide(rows: readonly PeerPlacementRow[]): PlacementDecision {
    if (!this.ctx.file().autoBalance) return { kind: "manual", reason: "Auto-balance is off, so choose a machine yourself." };
    return choosePlacement(rows.filter((row) => row.environmentId === LOCAL_PLACEMENT_ID || this.ctx.environments().some((live) => live.stored.id === row.environmentId)));
  }

  /** Read-only questions from Settings and the composer. */
  query(raw: unknown): Promise<PeerEnvironmentsQueryResult> {
    const parsed = peerEnvironmentsQuerySchema.safeParse(raw);
    if (!parsed.success) return Promise.reject(new Error("That question is not valid."));
    return this.runQuery(parsed.data);
  }

  private async runQuery(query: ReturnType<typeof peerEnvironmentsQuerySchema.parse>): Promise<PeerEnvironmentsQueryResult> {
    switch (query.type) {
      case "placement":
        return { type: "placement", rows: await this.placementRows() };
      case "delegations":
        return { type: "delegations", records: this.ctx.delegations() };
      case "placeDraft": {
        const rows = await this.placementRows();
        const decision = this.decide(rows);
        const existing = this.drafts.get(query.draftId) ?? null;
        // A draft keeps its machine while that machine is still a connected choice; new drafts only.
        const chosen = keepDraftPlacement(existing, decision, (id) => rows.some((row) => row.environmentId === id && row.reachable));
        if (chosen) this.drafts.set(query.draftId, chosen);
        else this.drafts.delete(query.draftId);
        if (this.drafts.size > 200) this.drafts.delete(this.drafts.keys().next().value as string);
        return { type: "placeDraft", draftId: query.draftId, autoBalance: this.ctx.file().autoBalance, decision, chosen, rows };
      }
      case "overrideDraft": {
        const rows = await this.placementRows();
        if (!rows.some((row) => row.environmentId === query.environmentId)) throw new Error("That machine is not connected.");
        const chosen = { environmentId: query.environmentId, source: "manual" as const };
        this.drafts.set(query.draftId, chosen);
        return { type: "placeDraft", draftId: query.draftId, autoBalance: this.ctx.file().autoBalance, decision: this.decide(rows), chosen, rows };
      }
      case "projectGroups":
        return { type: "projectGroups", groups: await this.projectGroups() };
      case "topologyLinks":
        return { type: "topologyLinks", edges: await (this.ctx.topologyLinks?.() ?? Promise.resolve([])) };
      case "remoteThreads": {
        const result = this.ctx.remoteThreads
          ? await this.ctx.remoteThreads(query.environmentId)
          : {
              environmentId: query.environmentId,
              environmentName: query.environmentId,
              readOnly: true as const,
              connected: false,
              threads: [],
              truncated: false,
              error: "Remote thread browsing is not available.",
            };
        return { type: "remoteThreads", result };
      }
      case "usage": {
        const selected = query.environmentIds ? new Set(query.environmentIds) : null;
        const reports: EnvironmentUsageReport[] = [];
        const local = (await this.ctx.localUsage?.().catch(() => undefined)) ?? { status: "unavailable" as const, notice: "This Mac could not read its usage history." };
        reports.push({ environmentId: LOCAL_PLACEMENT_ID, name: "This Mac", ...local });
        await Promise.all(
          this.ctx.environments().map(async (live) => {
            const answer = await this.ctx.call(live.stored.id, { method: "GET", path: "/api/v1/usage", timeoutMs: 5000 });
            if (!answer.ok) reports.push({ environmentId: live.stored.id, name: live.stored.name, status: "unavailable", notice: `${live.stored.name}: ${answer.error}` });
            else if (answer.status === 403) reports.push({ environmentId: live.stored.id, name: live.stored.name, status: "unavailable", notice: `${live.stored.name} did not allow this link to read usage.` });
            else if (answer.status !== 200) reports.push({ environmentId: live.stored.id, name: live.stored.name, status: "unavailable", notice: `${live.stored.name} could not report usage.` });
            else reports.push({ environmentId: live.stored.id, name: live.stored.name, ...(answer.body as PeerUsageAnswer) });
          }),
        );
        return { type: "usage", usage: aggregateUsage(reports, selected), reports };
      }
      case "routePullRequest": {
        const tried: Array<{ environmentId: string; outcome: SourceControlOutcome }> = [];
        let lastRefusal: string | undefined;
        let lastDeniedCode: SourceControlDeniedCode | undefined;
        const candidates = this.ctx.environments().filter((live) => live.stored.sourceControl !== "off" && live.connected);
        if (query.operation === "pr-comment" && !query.body) throw new Error("Write the comment text.");
        for (const live of candidates) {
          const request =
            query.operation === "pr-view"
              ? { op: "pr-view" as const, repository: query.repository, number: query.number, originalLevel: live.stored.sourceControl }
              : { op: "pr-comment" as const, repository: query.repository, number: query.number, body: query.body!, originalLevel: live.stored.sourceControl };
          const answer = await this.ctx.call(live.stored.id, { method: "POST", path: "/api/v1/source-control", body: request, timeoutMs: 30_000 });
          const body = answer.ok ? (answer.body as (Partial<SourceControlAnswer> & { error?: unknown }) | null) : null;
          const result: SourceControlAnswer = answer.ok && answer.status === 200
            ? (answer.body as SourceControlAnswer)
            : {
                outcome: answer.ok && answer.status < 500 ? "refused" : "uncertain",
                message: answer.ok
                  ? (typeof body?.error === "string" ? body.error : `The other environment answered ${answer.status}.`)
                  : answer.error,
                ...(typeof body?.deniedCode === "string" ? { deniedCode: body.deniedCode as SourceControlDeniedCode } : {}),
              };
          tried.push({ environmentId: live.stored.id, outcome: result.outcome });
          if (result.message) lastRefusal = result.message;
          if (result.deniedCode) lastDeniedCode = result.deniedCode;
          // Only a clean refusal moves on to the next environment. An uncertain result is never retried elsewhere.
          if (!mayRetryElsewhere(result.outcome)) return { type: "routePullRequest", answer: { ...result, environmentId: live.stored.id }, tried };
        }
        return {
          type: "routePullRequest",
          answer: {
            outcome: "refused",
            message: candidates.length === 0 ? "No connected environment shares its source-control access with this one." : (lastRefusal ?? "No environment could do this."),
            ...(lastDeniedCode ? { deniedCode: lastDeniedCode } : {}),
          },
          tried,
        };
      }
    }
  }
}
