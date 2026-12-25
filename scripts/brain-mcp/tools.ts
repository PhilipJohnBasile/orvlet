// The tools of the Orvlet brain server (specs/orvlet-brain-mcp.md, "Tools"). Every write is a model write: unverified.
import { basename } from "node:path";
import { checkpointSession, handoffBrief, setSessionStatus, startSession } from "@orvlet/shared/agent-sessions";
import { TASK_PRIORITIES, TASK_STATUSES, createProject, projectBrief, recordDecision, rememberTask, setTaskStatus, type TaskPriority, type TaskStatus } from "@orvlet/shared/project-brain";
import { AUDIT_GENESIS, createRestorePoint, forgetMemory, pointAsOf, recoverRestorePoint, verifyAudit } from "@orvlet/shared/memory-lifecycle";
import { buildSoulRetentionReport, compareSoulVersions, createSoul, evaluateAgainstSoul, mountSoul, publishSoulVersion, REVISION_BINDING_KINDS, type CanonInput, type CriterionResult, type RevisionBindingKind } from "@orvlet/shared/soul-canons";
import { JUDGMENT_PACKS, listJudgmentPacks, loadJudgmentPack } from "@orvlet/shared/judgment-packs";
import { ingestPullRequest } from "@orvlet/shared/github-evidence";
import { fetchPullRequest } from "./github-fetch.js";
import { takeSnapshot } from "@orvlet/brain/workspace-walk";
import { compareSnapshots } from "@orvlet/shared/workspace-snapshot";
import { readinessReport } from "@orvlet/shared/revision-readiness";
import { ScarBook, renderScarsForPrompt } from "@orvlet/shared/scar-memory";
import {
  EVIDENCE_KINDS, SNAPSHOT_KEEP, evidenceOf, list, parseOverrides, projectOf, schema, storedSnapshots, str, stringOrList, strings, text, workspaceMarkerSnapshot,
  type ToolContext as BaseToolContext,
} from "./tool-helpers.js";

export interface ToolContext extends BaseToolContext {
  /** True only when the server was explicitly launched in owner-authority mode. */
  ownerAuthority?: boolean;
}

export function resolveOwnerAuthority(argv: readonly string[] = [], env: NodeJS.ProcessEnv = process.env): boolean {
  if (argv.includes("--owner-authority")) return true;
  const raw = env.ORVLET_BRAIN_OWNER_AUTHORITY?.trim().toLowerCase() ?? "";
  return raw === "1" || raw === "true" || raw === "yes";
}

export interface BrainTool {
  name: string;
  description: string;
  readOnly: boolean;
  /** True when the tool modifies judgment canons/mounts and requires explicit owner-authority mode. */
  ownerOnly?: boolean;
  /** True when the tool writes its own audit entries (the server then adds none). */
  audits?: boolean;
  inputSchema: Record<string, unknown>;
  run(args: Record<string, unknown>, context: ToolContext): { text: string; data?: unknown } | Promise<{ text: string; data?: unknown }>;
}

export const BRAIN_TOOLS: BrainTool[] = [
  {
    name: "brain_workspace_snapshot", readOnly: false,
    description: "Take a bounded snapshot of this workspace (every file's SHA-256, language, test files, and the function, class and type symbols of TypeScript, JavaScript and Python files) and keep it in the brain. It says when the listing is incomplete (file or size limits, unreadable files). The newest 5 are kept.",
    inputSchema: schema({ project: str, include_hidden: { type: "boolean" } }),
    run: async (args, ctx) => {
      const projectId = projectOf(args, ctx);
      const snapshot = await takeSnapshot(ctx.cwd, { includeHidden: args.include_hidden === true });
      const id = `snapshot:${snapshot.digest.slice(0, 16)}:${snapshot.takenAt}`;
      const meta = { writer: "system" as const, verified: true, source: "workspace-snapshot", sourceSha: snapshot.digest };
      ctx.graph.upsertNode(id, "RepositorySnapshot", `Snapshot of ${basename(ctx.cwd) || "workspace"} (${snapshot.files.length} files)`, { snapshot }, meta);
      ctx.graph.addEdge(projectId, "HAS_SNAPSHOT", id, {}, meta);
      for (const old of storedSnapshots(ctx.graph, projectId).slice(0, -SNAPSHOT_KEEP)) ctx.graph.forget(old.id, { allowVerified: true });
      const languages = Object.entries(snapshot.languages).map(([name, count]) => `${name}:${count}`).join(", ");
      return { text: `Snapshot ${id}: ${snapshot.files.length} files (${languages || "none"}), ${snapshot.testFiles} test files. ${snapshot.incomplete.length === 0 ? "The listing is complete." : `The listing is INCOMPLETE: ${snapshot.incomplete.slice(0, 3).map((issue) => issue.reason).join("; ")}.`}`, data: { id, complete: snapshot.incomplete.length === 0 } };
    },
  },
  {
    name: "brain_workspace_diff", readOnly: true,
    description: "Compare two workspace snapshots (default: the latest two): added, removed and changed files, and symbol changes (added, removed, signature changed; body-only edits are listed apart). If either snapshot was cut or a changed file's symbols could not be read, it says INCOMPLETE and never reports 'no change'.",
    inputSchema: schema({ project: str, from: str, to: str }),
    run: (args, ctx) => {
      const projectId = projectOf(args, ctx);
      const all = storedSnapshots(ctx.graph, projectId);
      const pick = (id: string) => {
        const found = all.find((entry) => entry.id === id);
        if (!found) throw new Error(`snapshot not found: ${id}`);
        return found.snapshot;
      };
      if (all.length < 2 && !(args.from && args.to)) throw new Error("There are fewer than two snapshots; take another with brain_workspace_snapshot.");
      const before = args.from ? pick(text(args, "from")) : all.at(-2)!.snapshot;
      const after = args.to ? pick(text(args, "to")) : all.at(-1)!.snapshot;
      const diff = compareSnapshots(before, after);
      const lines = [diff.noChange ? "NO CHANGE (both snapshots complete)." : diff.summary];
      if (diff.added.length) lines.push(`ADDED: ${diff.added.slice(0, 20).join(", ")}`);
      if (diff.removed.length) lines.push(`REMOVED: ${diff.removed.slice(0, 20).join(", ")}`);
      for (const change of diff.symbols.slice(0, 20)) lines.push(`SYMBOLS ${change.path}: +${change.added.join(",") || "-"} -${change.removed.join(",") || "-"} signature:${change.signatureChanged.join(",") || "-"}`);
      if (diff.bodyOnly.length) lines.push(`BODY ONLY: ${diff.bodyOnly.slice(0, 20).join(", ")}`);
      if (diff.symbolsUnknown.length) lines.push(`SYMBOLS UNKNOWN: ${diff.symbolsUnknown.slice(0, 20).join(", ")}`);
      return { text: lines.join("\n"), data: { complete: diff.complete, noChange: diff.noChange, changed: diff.changed.length } };
    },
  },
  {
    name: "brain_ingest_pr", readOnly: false,
    description: "Read one GitHub pull request, its comments, reviews and CI runs through the gh CLI (your own login, read-only GET calls) and record them as verified evidence bound to the head revision, with a receipt saying whether every list was read completely. This is the only tool that reaches the network, and only when called.",
    inputSchema: schema({ repository: str, number: { type: "integer", minimum: 1 } }, ["repository", "number"]),
    run: async (args, { graph }) => {
      if (typeof args.number !== "number") throw new Error("number must be an integer");
      const result = ingestPullRequest(graph, await fetchPullRequest(text(args, "repository"), args.number));
      const cut = Object.entries(result.endpoints).filter(([, endpoint]) => !endpoint.complete).map(([name, endpoint]) => `${name} (${endpoint.reason ?? "incomplete"})`);
      return { text: `Ingested ${result.prId} at ${result.headSha}: ${result.counts.comments} comments, ${result.counts.reviews} reviews, ${result.counts.runs} runs, ${result.counts.jobs} jobs. ${result.complete ? "The read was complete." : `The read was NOT complete: ${cut.join(", ")}.`}`, data: { id: result.prId, headSha: result.headSha, complete: result.complete } };
    },
  },
  {
    name: "brain_pack_list", readOnly: true, description: `List the built-in judgment packs (${JUDGMENT_PACKS.map((pack) => pack.slug).join(", ")}) and whether each is loaded. Nothing is loaded until you ask.`,
    inputSchema: schema({}),
    run: (_args, { graph }) => {
      const packs = listJudgmentPacks(graph);
      return { text: packs.map((pack) => `${pack.slug}@${pack.version} ${pack.loaded ? "[loaded]" : "[not loaded]"}: ${pack.description} (${pack.criteria} criteria, ${pack.evidenceRequired} need verified evidence)`).join("\n"), data: { loaded: packs.filter((pack) => pack.loaded).map((pack) => pack.slug) } };
    },
  },
  {
    name: "brain_pack_load", readOnly: false,
    description: "Load a built-in judgment pack when the work calls for it, and mount it on the project so it judges the work. Loading the same pack again changes nothing.",
    inputSchema: schema({ pack: { type: "string", enum: JUDGMENT_PACKS.map((pack) => pack.slug) }, project: str, mount: { type: "boolean" } }, ["pack"]),
    run: (args, ctx) => {
      const slug = text(args, "pack");
      const mount = args.mount !== false;
      const result = loadJudgmentPack(ctx.graph, slug, mount ? { mountOn: projectOf(args, ctx) } : {});
      return { text: `${result.created ? "Loaded" : "Already loaded"} ${slug}@${String(result.version.data.version)}${result.mounted ? " and mounted it on the project" : ""}.`, data: { id: result.version.id, created: result.created } };
    },
  },
  {
    name: "brain_soul_publish", readOnly: false, ownerOnly: true,
    description: "Publish an immutable, versioned judgment canon (a soul): modules of principles, failure patterns and weighted criteria. Requires explicit owner-authority mode (--owner-authority or ORVLET_BRAIN_OWNER_AUTHORITY=1). A criterion can require verified evidence and opt-in candidate-revision binding.",
    inputSchema: schema({ soul: str, title: str, version: str, canon: { type: "object", description: "{description?, passThreshold?, modules:[{id, title?, principles?, failurePatterns?, criteria:[{id, weight?, required?, severity?, evidenceRequired?, minimumVerifiedEvidence?, evidenceKinds?, allowNotApplicable?, revisionBindingRequired?, revisionBindingKinds?}]}]}" } }, ["soul", "version", "canon"]),
    run: (args, ctx) => {
      const soul = text(args, "soul");
      const writer = ctx.ownerAuthority ? "user" : "model";
      createSoul(ctx.graph, soul, text(args, "title", false) || soul, { writer });
      const { node, created } = publishSoulVersion(ctx.graph, soul, text(args, "version"), args.canon as CanonInput, { writer });
      return { text: created ? `Published ${node.label} (${String(node.data.digest).slice(0, 12)}).` : `${node.label} is already published with this content.`, data: { id: node.id, created } };
    },
  },
  {
    name: "brain_soul_mount", readOnly: false, ownerOnly: true, description: "Mount a soul on a project or work session; unpinned, it follows the latest published version. Requires explicit owner-authority mode (--owner-authority or ORVLET_BRAIN_OWNER_AUTHORITY=1).",
    inputSchema: schema({ project: str, session: str, soul: str, version: str, required: { type: "boolean" }, priority: { type: "integer" } }, ["soul"]),
    run: (args, ctx) => {
      const targetId = args.session ? text(args, "session") : projectOf(args, ctx);
      const writer = ctx.ownerAuthority ? "user" : "model";
      mountSoul(ctx.graph, targetId, text(args, "soul"), {
        ...(args.version ? { version: text(args, "version") } : {}),
        required: args.required !== false,
        ...(typeof args.priority === "number" ? { priority: args.priority } : {}),
        writer,
      });
      return { text: `Mounted ${text(args, "soul")}${args.version ? `@${text(args, "version")}` : " (latest)"} on ${targetId}.` };
    },
  },
  {
    name: "brain_soul_evaluate", readOnly: false,
    description: "Score work against the project's mounted souls (with optional session mounts, session_overrides, and candidate_revision binding). A criterion that requires evidence or candidate-revision binding only passes with matching verified evidence; a bare pass becomes unknown.",
    inputSchema: schema({
      project: str, session: str,
      session_overrides: { type: "array", items: { type: "object", properties: { soul: str, version: str, required: { type: "boolean" }, priority: { type: "integer" } }, required: ["soul"] } },
      subject: str, candidate_revision: str, candidate_revision_kind: { type: "string", enum: [...REVISION_BINDING_KINDS] },
      gate_id: str, resume_from_evaluation_id: str,
      results: { type: "array", items: { type: "object", properties: { criterion: str, status: { type: "string", enum: ["pass", "warn", "fail", "unknown", "not_applicable"] }, notes: str, evidence_ids: strings }, required: ["criterion", "status"] } },
    }, ["subject", "results"]),
    run: (args, ctx) => {
      const results = (Array.isArray(args.results) ? args.results : []).map((entry): CriterionResult => {
        const item = entry as Record<string, unknown>;
        return { criterion: String(item.criterion ?? ""), status: String(item.status ?? "unknown") as CriterionResult["status"], ...(typeof item.notes === "string" ? { notes: item.notes } : {}), evidenceIds: Array.isArray(item.evidence_ids) ? item.evidence_ids.map(String) : [] };
      });
      const sessionOverrides = parseOverrides(args.session_overrides);
      const candidateRevisionValue = text(args, "candidate_revision", false).trim();
      const candidateRevisionKind = text(args, "candidate_revision_kind", false).trim() as RevisionBindingKind | "";
      const evaluation = evaluateAgainstSoul(ctx.graph, text(args, "subject"), projectOf(args, ctx), results, {
        ...(args.session ? { sessionId: text(args, "session") } : {}),
        ...(sessionOverrides ? { sessionOverrides } : {}),
        ...(candidateRevisionValue ? { candidateRevision: candidateRevisionKind ? { value: candidateRevisionValue, kind: candidateRevisionKind } : candidateRevisionValue } : {}),
        ...(args.gate_id ? { gateId: text(args, "gate_id") } : {}),
        ...(args.resume_from_evaluation_id ? { resumeFromEvaluationId: text(args, "resume_from_evaluation_id") } : {}),
      });
      const lines = [`${evaluation.overallStatus.toUpperCase()} (score ${evaluation.score.toFixed(2)})`, ...evaluation.criteria.filter((item) => item.downgradeReasons.length > 0).map((item) => `- ${item.key}: asked ${item.requestedStatus}, counted as ${item.effectiveStatus} (${item.downgradeReasons.join(", ")})`)];
      return { text: lines.join("\n"), data: { id: evaluation.id, overall: evaluation.overallStatus, passed: evaluation.passed, contextDigest: evaluation.contextDigest, ...(evaluation.candidateRevision ? { candidateRevision: evaluation.candidateRevision } : {}), ...(evaluation.gateId ? { gateId: evaluation.gateId } : {}) } };
    },
  },
  {
    name: "brain_soul_compare_versions", readOnly: true,
    description: "Compare two published soul versions (slug@semver): returns structural, tenet, criterion, threshold, and digest differences.",
    inputSchema: schema({ from: str, to: str }, ["from", "to"]),
    run: (args, { graph }) => {
      const diff = compareSoulVersions(graph, text(args, "from"), text(args, "to"));
      return { text: diff.summary, data: diff };
    },
  },
  {
    name: "brain_soul_retention_report", readOnly: true,
    description: "Compare baseline and candidate persisted soul evaluations across identical task corpora and resolved soul digests for regression gating.",
    inputSchema: schema({ baseline: { oneOf: [str, strings] }, candidate: { oneOf: [str, strings] }, minimum_retention: { type: "number", minimum: 0, maximum: 1 } }, ["baseline", "candidate"]),
    run: (args, { graph }) => {
      const report = buildSoulRetentionReport(graph, stringOrList(args, "baseline"), stringOrList(args, "candidate"), {
        ...(typeof args.minimum_retention === "number" ? { minimumRetention: args.minimum_retention } : {}),
      });
      return { text: report.summary, data: report };
    },
  },
  {
    name: "brain_forget", readOnly: false, audits: true,
    description: "Forget one memory (a task, decision, scar, claim...) and everything attached only to it. The removal is written to the audit log. Verified evidence cannot be forgotten by a model.",
    inputSchema: schema({ id: str, reason: str }, ["id"]),
    run: (args, ctx) => {
      const id = text(args, "id");
      const result = forgetMemory(ctx.graph, ctx.audit, id, { actor: "model", reason: text(args, "reason", false) });
      return { text: result.deleted ? `Forgot ${id}.` : `Nothing to forget: ${id} is not in the brain.`, data: { deleted: result.deleted } };
    },
  },
  {
    name: "brain_restore_point", readOnly: false,
    description: "Save a checksummed restore point of the whole brain, so it can be read as it was at this time. The newest 10 are kept.",
    inputSchema: schema({ label: str }, ["label"]),
    run: (args, ctx) => {
      const point = createRestorePoint(ctx.graph, ctx.restorePoints, text(args, "label"));
      return { text: `Restore point ${point.id} (${point.counts.nodes} nodes, ${point.counts.edges} edges, sha256 ${point.sha256.slice(0, 12)}).`, data: { id: point.id } };
    },
  },
  {
    name: "brain_as_of", readOnly: true,
    description: "Time travel: read the project brief as it was at a time (an ISO time), from the latest restore point made at or before it. The live brain is not changed.",
    inputSchema: schema({ time: str, project: str }, ["time"]),
    run: (args, ctx) => {
      const point = pointAsOf(ctx.restorePoints, text(args, "time"));
      if (!point) return { text: `No restore point was made at or before ${text(args, "time")}.`, data: { found: false } };
      const past = recoverRestorePoint(point);
      const id = text(args, "project", false).trim() || `project:${basename(ctx.cwd) || "workspace"}`;
      if (!past.getNode(id)) return { text: `Restore point ${point.id} (${point.createdAt}) has no project ${id}.`, data: { found: false } };
      return { text: `AS OF ${point.createdAt} (restore point ${point.label || point.id})\n${projectBrief(past, id).context}`, data: { found: true, point: point.id } };
    },
  },
  {
    name: "brain_audit_verify", readOnly: true, description: "Check that the brain's audit log is intact: every entry links to the one before it and matches its hash.",
    inputSchema: schema({}),
    run: (_args, ctx) => {
      const verdict = verifyAudit(ctx.audit);
      return { text: verdict.ok ? `The audit log is intact (${verdict.length} entries).` : `The audit log is broken at entry ${verdict.brokenAt}: ${verdict.reason}.`, data: verdict };
    },
  },
  {
    name: "brain_audit_recent", readOnly: true, description: "List the most recent audit entries: who changed what, when.",
    inputSchema: schema({ limit: { type: "integer", minimum: 1, maximum: 50 } }),
    run: (args, ctx) => {
      const limit = typeof args.limit === "number" ? args.limit : 10;
      const lines = ctx.audit.slice(-limit).map((event) => `#${event.seq} ${event.at} ${event.actor} ${event.action}${event.subject ? ` ${event.subject}` : ""}`);
      return { text: lines.length > 0 ? lines.join("\n") : "The audit log is empty.", data: { total: ctx.audit.length, head: ctx.audit.at(-1)?.hash ?? AUDIT_GENESIS } };
    },
  },
  {
    name: "brain_evidence_bundle", readOnly: true,
    description: "Read a bounded, provenance-bearing evidence bundle around a node (a project, task or decision): the subject first, then blockers, current and verified evidence, stale evidence last. Superseded claims leave it.",
    inputSchema: schema({ subject: str, query: str, revision: str, max_chars: { type: "integer", minimum: 1000, maximum: 100000 } }, ["subject"]),
    run: (args, { graph }) => {
      const subject = text(args, "subject");
      if (!graph.getNode(subject)) throw new Error(`node not found: ${subject}`);
      const bundle = graph.evidenceBundle(subject, {
        ...(args.query ? { query: text(args, "query") } : {}),
        ...(args.revision ? { currentSha: text(args, "revision") } : {}),
        ...(typeof args.max_chars === "number" ? { maxChars: args.max_chars } : {}),
      });
      return { text: `${bundle.context}\n[policy: ${bundle.policy}]`, data: { used: bundle.usedChars, truncated: bundle.truncated, suppressed: bundle.suppressedSuperseded.length } };
    },
  },
  {
    name: "brain_readiness", readOnly: true,
    description: "Ask whether a subject is ready for an exact revision. It is ready only with a complete verified ingestion receipt and a verified successful run for that exact revision and no blocker. Your own statements are unverified and can never make it ready.",
    inputSchema: schema({ subject: str, revision: str }, ["subject", "revision"]),
    run: (args, { graph }) => {
      const report = readinessReport(graph, text(args, "subject"), text(args, "revision"));
      return { text: report.ready ? `READY for ${report.currentSha}.` : `NOT READY for ${report.currentSha}: ${report.reasons.join("; ")}.`, data: { ready: report.ready, reasons: report.reasons } };
    },
  },
  {
    name: "brain_project_brief", readOnly: true, description: "Read the project's brief: next actions, blocked tasks and the decisions in force. Unverified items are marked.",
    inputSchema: schema({ project: str }),
    run: (args, ctx) => {
      const brief = projectBrief(ctx.graph, projectOf(args, ctx));
      return { text: brief.context, data: { taskCounts: brief.taskCounts } };
    },
  },
  {
    name: "brain_project_create", readOnly: false, description: "Create a project in this workspace's brain.",
    inputSchema: schema({ name: str, description: str }, ["name"]),
    run: (args, { graph }) => {
      const project = createProject(graph, text(args, "name"), { description: text(args, "description", false) });
      return { text: `Project ${project.label} (${project.id}).`, data: { id: project.id } };
    },
  },
  {
    name: "brain_task_remember", readOnly: false, description: "Remember a task of the project, optionally blocked by other tasks.",
    inputSchema: schema({ project: str, title: str, description: str, status: { type: "string", enum: [...TASK_STATUSES] }, priority: { type: "string", enum: [...TASK_PRIORITIES] }, blocked_by: strings }, ["title"]),
    run: (args, ctx) => {
      const task = rememberTask(ctx.graph, projectOf(args, ctx), text(args, "title"), {
        description: text(args, "description", false),
        ...(args.status ? { status: text(args, "status") as TaskStatus } : {}),
        ...(args.priority ? { priority: text(args, "priority") as TaskPriority } : {}),
        blockedBy: list(args, "blocked_by"),
      });
      return { text: `Task ${task.label} (${task.id}).`, data: { id: task.id } };
    },
  },
  {
    name: "brain_task_status", readOnly: false, description: "Change a task's status.",
    inputSchema: schema({ task: str, status: { type: "string", enum: [...TASK_STATUSES] }, note: str }, ["task", "status"]),
    run: (args, { graph }) => {
      const task = setTaskStatus(graph, text(args, "task"), text(args, "status") as TaskStatus, args.note === undefined ? undefined : text(args, "note"));
      return { text: `Task ${task.label} is ${String(task.data.status)}.` };
    },
  },
  {
    name: "brain_decision_record", readOnly: false, description: "Record a decision and why; it can supersede an earlier decision.",
    inputSchema: schema({ project: str, title: str, rationale: str, supersedes: str }, ["title", "rationale"]),
    run: (args, ctx) => {
      const decision = recordDecision(ctx.graph, projectOf(args, ctx), text(args, "title"), text(args, "rationale"), {
        ...(args.supersedes ? { supersedesId: text(args, "supersedes") } : {}),
      });
      return { text: `Decision ${decision.label} (${decision.id}).`, data: { id: decision.id } };
    },
  },
  {
    name: "brain_scar_record", readOnly: false,
    description: "After a mistake you made and recovered from, record what went wrong, why, and the lesson. Evidence of the mistake is required (a failed tool call, a failed check, a correction). The scar is unverified.",
    inputSchema: schema({ mistake: str, cause: str, lesson: str, triggers: strings, evidence: { type: "array", items: { type: "object", properties: { kind: { type: "string", enum: EVIDENCE_KINDS }, ref: str, sha: str }, required: ["kind", "ref"] } } }, ["mistake", "lesson", "triggers", "evidence"]),
    run: (args, { graph }) => {
      const { scar, created } = new ScarBook(graph).record({ mistake: text(args, "mistake"), cause: text(args, "cause", false), lesson: text(args, "lesson"), triggers: list(args, "triggers"), evidence: evidenceOf(args) });
      return { text: created ? `Recorded scar ${scar.id} (unverified).` : `This lesson was already a scar; it has now happened ${scar.recurrence} times (${scar.id}).`, data: { id: scar.id, created, recurrence: scar.recurrence } };
    },
  },
  {
    name: "brain_scar_recall", readOnly: true, description: "Before starting a task, recall lessons from earlier mistakes that look like it. Re-check each against the current code.",
    inputSchema: schema({ task: str }, ["task"]),
    run: (args, { graph }) => {
      const scars = new ScarBook(graph).recall(text(args, "task"));
      return { text: scars.length > 0 ? renderScarsForPrompt(scars) : "No earlier mistakes look like this task.", data: { ids: scars.map((scar) => scar.id) } };
    },
  },
  {
    name: "brain_scar_retire", readOnly: false, description: "Retire a scar that no longer applies.",
    inputSchema: schema({ scar: str, reason: str }, ["scar", "reason"]),
    run: (args, { graph }) => {
      const scar = new ScarBook(graph).retire(text(args, "scar"), text(args, "reason"));
      return { text: `Retired ${scar.id}.` };
    },
  },
  {
    name: "brain_session_start", readOnly: false, description: "Start a durable work session with a goal and baseline workspace marker; the previous active session is paused.",
    inputSchema: schema({ project: str, goal: str, refresh_workspace: { type: "boolean" } }, ["goal"]),
    run: async (args, ctx) => {
      const workspaceSnapshot = args.refresh_workspace === false ? undefined : await workspaceMarkerSnapshot(ctx.cwd);
      const session = startSession(ctx.graph, projectOf(args, ctx), text(args, "goal"), { ...(workspaceSnapshot ? { workspaceSnapshot } : {}) });
      return { text: `Session ${session.id} started.`, data: { id: session.id } };
    },
  },
  {
    name: "brain_session_checkpoint", readOnly: false, description: "Record where the work stands (with a copied immutable workspace marker) so a later task can continue from here.",
    inputSchema: schema({ session: str, summary: str, next_steps: strings, files: strings, open_questions: strings, refresh_workspace: { type: "boolean" } }, ["summary"]),
    run: async (args, ctx) => {
      const project = projectOf(args, ctx);
      const current = handoffBrief(ctx.graph, project).session;
      const id = text(args, "session", false).trim() || current?.id;
      if (!id) throw new Error("There is no work session yet; call brain_session_start first.");
      const workspaceSnapshot = args.refresh_workspace === false ? undefined : await workspaceMarkerSnapshot(ctx.cwd);
      const { checkpoint, number } = checkpointSession(ctx.graph, id, {
        summary: text(args, "summary"), nextSteps: list(args, "next_steps"), files: list(args, "files"), openQuestions: list(args, "open_questions"),
        ...(workspaceSnapshot ? { workspaceSnapshot } : {}),
      });
      return { text: `Checkpoint ${number} saved (${checkpoint.id}).`, data: { id: checkpoint.id, number } };
    },
  },
  {
    name: "brain_session_resume", readOnly: true, description: "Read where the last session stopped: goal, latest checkpoint, file/symbol diff since checkpoint, next steps, open tasks and decisions in force.",
    inputSchema: schema({ project: str, refresh_workspace: { type: "boolean" }, max_file_changes: { type: "integer", minimum: 1, maximum: 500 } }),
    run: async (args, ctx) => {
      const currentSnapshot = args.refresh_workspace === false ? undefined : await workspaceMarkerSnapshot(ctx.cwd);
      const brief = handoffBrief(ctx.graph, projectOf(args, ctx), {
        ...(currentSnapshot ? { currentSnapshot } : {}),
        ...(typeof args.max_file_changes === "number" ? { maxFileChanges: args.max_file_changes } : {}),
      });
      return { text: brief.context, data: { recommendedAction: brief.recommendedAction, changed: brief.workspaceChange?.changed ?? null, sessionId: brief.session?.id ?? null, checkpointId: brief.checkpoint?.id ?? null } };
    },
  },
];

export { setSessionStatus };
