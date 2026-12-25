// Doctor repairs (specs/doctor-repairs.md): the closed catalog, its eligibility from Host facts, the
// analysis prompt and the strict parser of the model's reply. Pure. The model only chooses among
// entries computed here; its words are never executed.
import { z } from "zod";
import type { DoctorReport } from "./session-doctor.js";

export const DOCTOR_REPAIR_IDS = [
  "enable-default-model",
  "enable-default-provider",
  "choose-default-model",
  "clear-default-model",
  "clear-cache",
  "remove-stale-folder-trust",
] as const;
export type DoctorRepairId = (typeof DOCTOR_REPAIR_IDS)[number];

export interface DoctorRepairFacts {
  /** The stored default, options included, so Undo restores it exactly. */
  readonly defaultSelection?: {
    readonly providerId: string;
    readonly modelId: string;
    readonly options?: { readonly reasoningLevel?: string };
  };
  readonly providers: ReadonlyArray<{
    readonly providerId: string;
    readonly name: string;
    readonly enabled: boolean;
    readonly models: ReadonlyArray<{ readonly modelId: string; readonly enabled: boolean }>;
  }>;
  /** Regenerable caches the Host registers by id (never a user-chosen path). */
  readonly caches?: ReadonlyArray<{ readonly id: string; readonly label: string; readonly bytes: number; readonly files: number }>;
  /** Local folders trusted for automation that no longer exist on this machine. */
  readonly staleFolderTrust?: ReadonlyArray<{ readonly key: string; readonly decidedAt: number }>;
}

/** One eligible catalog entry with its concrete target. */
export interface DoctorRepairCandidate {
  readonly repair: DoctorRepairId;
  /** Stable key of the target: `provider/model`, a provider id, or `default`. */
  readonly target: string;
  readonly title: string;
  /** Exactly what Apply changes, in plain English. */
  readonly change: string;
}

export interface DoctorRepairProposal extends DoctorRepairCandidate {
  /** The model's one-line reason, shown as its words. */
  readonly reason: string;
}

export interface DoctorRepairRefusal {
  readonly repair: string;
  readonly target?: string;
  readonly why: string;
}

export interface DoctorRepairAnalysis {
  readonly proposals: readonly DoctorRepairProposal[];
  readonly refused: readonly DoctorRepairRefusal[];
  /** Which model answered; absent when no model was asked (nothing was eligible). */
  readonly model?: { readonly providerId: string; readonly modelId: string };
  readonly eligible: number;
}

export const DOCTOR_REPAIR_JOURNAL_LIMIT = 50;
export const DOCTOR_REPAIR_MAX_CHOICES = 20;

export const doctorRepairEntrySchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]{8,64}$/u),
    repair: z.enum(DOCTOR_REPAIR_IDS),
    target: z.string().min(1).max(600),
    change: z.string().max(600),
    appliedAt: z.string(),
    before: z.unknown(),
    after: z.unknown(),
    undoneAt: z.string().optional(),
  })
  .strict();
export type DoctorRepairEntry = z.infer<typeof doctorRepairEntrySchema>;
export const doctorRepairJournalSchema = z
  .object({ version: z.literal(1), entries: z.array(doctorRepairEntrySchema).max(DOCTOR_REPAIR_JOURNAL_LIMIT) })
  .strict();

const workspaceRequest = {
  workspacePath: z.string().min(1).max(16_384).optional(),
  workspaceIdentity: z.string().max(4096).optional(),
};
export const doctorRepairAnalyzeRequestSchema = z.object(workspaceRequest).strict();
export const doctorRepairApplyRequestSchema = z
  .object({ ...workspaceRequest, repair: z.enum(DOCTOR_REPAIR_IDS), target: z.string().min(1).max(600) })
  .strict();
export const doctorRepairUndoRequestSchema = z.object({ entryId: z.string().regex(/^[a-z0-9-]{8,64}$/u) }).strict();

const modelKey = (providerId: string, modelId: string) => `${providerId}/${modelId}`;

/** The default chat model's problem, or undefined when it is usable or unset. */
export function defaultModelProblem(facts: DoctorRepairFacts):
  | "provider-missing"
  | "provider-off"
  | "model-missing"
  | "model-off"
  | undefined {
  const selection = facts.defaultSelection;
  if (!selection) return undefined;
  const provider = facts.providers.find((candidate) => candidate.providerId === selection.providerId);
  if (!provider) return "provider-missing";
  if (!provider.enabled) return "provider-off";
  const model = provider.models.find((candidate) => candidate.modelId === selection.modelId);
  if (!model) return "model-missing";
  if (!model.enabled) return "model-off";
  return undefined;
}

/** The eligible catalog entries for these facts, each with its concrete target. Pure. */
export function eligibleDoctorRepairs(facts: DoctorRepairFacts): DoctorRepairCandidate[] {
  return [...defaultModelRepairs(facts), ...cacheRepairs(facts), ...folderTrustRepairs(facts)];
}

const formatBytes = (bytes: number) =>
  bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

function cacheRepairs(facts: DoctorRepairFacts): DoctorRepairCandidate[] {
  return (facts.caches ?? [])
    .filter((cache) => cache.files > 0)
    .map((cache) => ({
      repair: "clear-cache" as const,
      target: cache.id,
      title: `Clear the ${cache.label}`,
      change: `Sets aside the ${cache.label} (${cache.files} files, ${formatBytes(cache.bytes)}); Orvlet rebuilds it when needed. Undo puts it back.`,
    }));
}

function folderTrustRepairs(facts: DoctorRepairFacts): DoctorRepairCandidate[] {
  return (facts.staleFolderTrust ?? []).slice(0, DOCTOR_REPAIR_MAX_CHOICES).map((entry) => ({
    repair: "remove-stale-folder-trust" as const,
    target: entry.key,
    title: "Remove trust for a folder that no longer exists",
    change: `Removes the folder trust entry for ${entry.key}, which no longer exists; a new folder at that path would be asked about again.`,
  }));
}

/** Findings behind the non-model entries, for the prompt (the doctor report has no line for them). */
export function doctorRepairFindings(facts: DoctorRepairFacts): string[] {
  return [
    ...(facts.caches ?? []).map((cache) => `- Cache "${cache.label}": ${cache.files} files, ${formatBytes(cache.bytes)}.`),
    ...(facts.staleFolderTrust ?? []).map((entry) => `- Folder trust: ${entry.key} is trusted but the folder no longer exists.`),
  ];
}

function defaultModelRepairs(facts: DoctorRepairFacts): DoctorRepairCandidate[] {
  const problem = defaultModelProblem(facts);
  const selection = facts.defaultSelection;
  if (!problem || !selection) return [];
  const provider = facts.providers.find((candidate) => candidate.providerId === selection.providerId);
  const providerName = provider?.name || selection.providerId;
  const current = `${providerName} / ${selection.modelId}`;
  const candidates: DoctorRepairCandidate[] = [];
  if (problem === "model-off") {
    candidates.push({
      repair: "enable-default-model",
      target: modelKey(selection.providerId, selection.modelId),
      title: "Turn on the default model",
      change: `Turns on the model ${selection.modelId} of ${providerName} in Settings → Models.`,
    });
  }
  if (problem === "provider-off") {
    candidates.push({
      repair: "enable-default-provider",
      target: selection.providerId,
      title: "Turn on the default model's provider",
      change: `Turns on the provider ${providerName} in Settings → Models.`,
    });
  }
  const choices = facts.providers
    .filter((candidate) => candidate.enabled)
    .flatMap((candidate) =>
      candidate.models
        .filter((model) => model.enabled)
        .map((model) => ({ provider: candidate, modelId: model.modelId })),
    )
    .slice(0, DOCTOR_REPAIR_MAX_CHOICES);
  for (const choice of choices) {
    candidates.push({
      repair: "choose-default-model",
      target: modelKey(choice.provider.providerId, choice.modelId),
      title: "Choose another default model",
      change: `Changes the default chat model from ${current} to ${choice.provider.name || choice.provider.providerId} / ${choice.modelId}.`,
    });
  }
  candidates.push({
    repair: "clear-default-model",
    target: "default",
    title: "Remove the default model setting",
    change: `Removes the default chat model (${current}); new tasks use the first available model.`,
  });
  return candidates;
}

/** The one request sent to the model. Holds only the report and the candidates. Pure. */
export function buildDoctorRepairPrompt(
  report: DoctorReport,
  candidates: readonly DoctorRepairCandidate[],
  findings: readonly string[] = [],
): string {
  const checks = report.checks
    .map((check) => `- [${check.status}] ${check.title}: ${check.detail}${check.fix ? ` Fix: ${check.fix}` : ""}`)
    .join("\n");
  const offered = candidates.map((candidate) => `- repair "${candidate.repair}", target "${candidate.target}": ${candidate.change}`).join("\n");
  return [
    "You are helping repair a local Orvlet setup. Below is its diagnostic report and the only repairs that can be applied.",
    "Choose the repairs from the list that fix the reported problems. You cannot run commands or propose anything not listed.",
    "Answer with JSON only, exactly this shape, and nothing else:",
    '{"proposals":[{"repair":"<repair id>","target":"<target>","reason":"<one sentence>"}]}',
    "Use an empty proposals array when no listed repair fits. Only choose a repair that addresses a reported problem or finding.",
    "",
    "Diagnostic report:",
    checks,
    "",
    ...(findings.length ? ["Other findings:", ...findings, ""] : []),
    "Repairs that can be applied:",
    offered,
  ].join("\n");
}

const replySchema = z.object({
  proposals: z.array(z.object({ repair: z.string(), target: z.string().optional(), reason: z.string().optional() }).passthrough()).max(50),
});

function cleanReason(reason: string | undefined): string {
  // eslint-disable-next-line no-control-regex -- Model text is shown as text only.
  const line = (reason ?? "").replace(/[\u0000-\u001f\u007f]/gu, " ").replace(/\s+/gu, " ").trim();
  return line.slice(0, 300) || "No reason given.";
}

function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/u.exec(trimmed)?.[1];
  const source = fenced ?? trimmed;
  const start = source.indexOf("{");
  const end = source.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("not JSON");
  return JSON.parse(source.slice(start, end + 1));
}

/** Matches the model's reply against the candidates: offered, or refused with why. Pure. */
export function parseDoctorRepairReply(
  text: string,
  candidates: readonly DoctorRepairCandidate[],
): { proposals: DoctorRepairProposal[]; refused: DoctorRepairRefusal[] } {
  let parsed: z.infer<typeof replySchema>;
  try {
    parsed = replySchema.parse(extractJson(text));
  } catch {
    return {
      proposals: [],
      refused: [{ repair: text.trim().slice(0, 120) || "(empty reply)", why: "The model's reply was not the requested JSON; nothing was offered." }],
    };
  }
  const proposals: DoctorRepairProposal[] = [];
  const refused: DoctorRepairRefusal[] = [];
  const seen = new Set<string>();
  for (const item of parsed.proposals) {
    const repair = item.repair.trim().slice(0, 200);
    const target = item.target?.trim().slice(0, 600);
    if (!(DOCTOR_REPAIR_IDS as readonly string[]).includes(repair)) {
      refused.push({ repair, ...(target ? { target } : {}), why: "Not in the repair catalog; Orvlet never runs commands from an analysis." });
      continue;
    }
    const candidate = candidates.find((entry) => entry.repair === repair && (entry.target === target || (target === undefined && candidates.filter((other) => other.repair === repair).length === 1)));
    if (!candidate) {
      refused.push({ repair, ...(target ? { target } : {}), why: "This repair does not apply to the current setup with that target." });
      continue;
    }
    const key = `${candidate.repair}\u0000${candidate.target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    proposals.push({ ...candidate, reason: cleanReason(item.reason) });
  }
  return { proposals, refused };
}
