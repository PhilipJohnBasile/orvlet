// `/boost` and `/review` (specs/multi-agent-commands.md): desktop app commands handled in the
// composer. Pure parsing of the typed text; nothing here opens a dialog or sends anything.
import {
  ATTEMPT_MAX_COUNT,
  ATTEMPT_MIN_COUNT,
  isExtensionModelProviderId,
  parseRevisionTarget,
} from "@orvlet/shared";
import type { MoaModelRef } from "@orvlet/shared/mixture-of-agents";
import type { ChangeReviewReviewer } from "@orvlet/shared/change-review";
import type { ModelSelectionView } from "@orvlet/services";

export type BoostSlashCommand =
  | { ok: true; task: string; attempts: number }
  | { ok: false; message: string };

export type ReviewSlashCommand =
  | { ok: true; target: string; reviewers?: ChangeReviewReviewer[] }
  | { ok: false; message: string };

const BOOST_RE = /^\/boost(?:\s+([\s\S]*))?$/iu;
const REVIEW_RE = /^\/review(?:\s+([\s\S]*))?$/iu;

/** `/boost [--attempts N] <task>`; the flag may also be written `--attempts=N` or `-n N`. */
export function parseBoostSlashCommand(text: string): BoostSlashCommand | null {
  const match = BOOST_RE.exec(text.trim());
  if (!match) return null;
  let rest = (match[1] ?? "").trim();
  let attempts = ATTEMPT_MIN_COUNT;
  const flag = /^(?:--attempts(?:=|\s+)|-n\s+)(\S+)\s*/u.exec(rest);
  if (flag) {
    const value = Number(flag[1]);
    if (!Number.isInteger(value) || value < ATTEMPT_MIN_COUNT || value > ATTEMPT_MAX_COUNT) {
      return { ok: false, message: `Choose between ${ATTEMPT_MIN_COUNT} and ${ATTEMPT_MAX_COUNT} attempts.` };
    }
    attempts = value;
    rest = rest.slice(flag[0].length).trim();
  }
  if (!rest) return { ok: false, message: "Describe the task after /boost." };
  return { ok: true, task: rest, attempts };
}

/** `--parallel`: three focused reviewers on the review model. */
export const PARALLEL_REVIEWERS: readonly ChangeReviewReviewer[] = [
  { focus: "correctness" },
  { focus: "security" },
  { focus: "tests" },
];

/**
 * `/review [--parallel | --models p/m,p/m[,p/m]] [branch|commit|range]`. The target is validated here
 * and again by the Host; `--models` names 2–3 distinct configured models (`available`), the first
 * `/` separating provider and model.
 */
export function parseReviewSlashCommand(text: string, available?: readonly MoaModelRef[]): ReviewSlashCommand | null {
  const match = REVIEW_RE.exec(text.trim());
  if (!match) return null;
  const tokens = (match[1] ?? "").trim().split(/\s+/u).filter(Boolean);
  let reviewers: ChangeReviewReviewer[] | undefined;
  let parallel = false;
  let models: string | undefined;
  while (tokens[0]?.startsWith("--")) {
    const flag = tokens.shift()!;
    if (flag === "--parallel") parallel = true;
    else if (flag === "--models") models = tokens.shift() ?? "";
    else if (flag.startsWith("--models=")) models = flag.slice("--models=".length);
    else return { ok: false, message: `Unknown /review option ${flag}. Use --parallel or --models.` };
  }
  if (parallel && models !== undefined) return { ok: false, message: "Use --parallel or --models, not both." };
  if (parallel) reviewers = PARALLEL_REVIEWERS.map((reviewer) => ({ ...reviewer }));
  if (models !== undefined) {
    const names = models.split(",").map((name) => name.trim()).filter(Boolean);
    if (names.length < 2 || names.length > 3) return { ok: false, message: "--models needs 2 or 3 models: --models provider/model,provider/model." };
    if (new Set(names).size !== names.length) return { ok: false, message: "Name each model only once." };
    reviewers = [];
    for (const name of names) {
      const slash = name.indexOf("/");
      const ref = slash > 0 ? { providerId: name.slice(0, slash), modelId: name.slice(slash + 1) } : undefined;
      if (!ref?.modelId || (available && !available.some((model) => model.providerId === ref.providerId && model.modelId === ref.modelId))) {
        return { ok: false, message: `${name} is not a configured model. Write it as provider/model.` };
      }
      reviewers.push({ focus: "general", modelSelection: ref });
    }
  }
  const target = tokens.join(" ");
  const parsed = parseRevisionTarget(target);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  return { ok: true, target, ...(reviewers ? { reviewers } : {}) };
}

/** Configured, enabled models of the view, for `/moa` flags (specs/mixture-of-agents.md). */
export function moaModelRefs(view: ModelSelectionView | null | undefined): MoaModelRef[] {
  if (!view) return [];
  // Extension models answer only the task's own turns (specs/extensions-model-providers.md).
  return view.providers.filter((provider) => !isExtensionModelProviderId(provider.providerId)).flatMap((provider) =>
    provider.models
      .filter((model) => (model.config as { enabled?: boolean }).enabled !== false)
      .map((model) => ({ providerId: String(provider.providerId), modelId: String(model.modelId) })),
  );
}

/** The `/` menu entries of the app commands (inserted as text so the user types the argument). */
export const MULTI_AGENT_APP_COMMANDS = [
  {
    value: "boost",
    insertText: "/boost ",
    description: "Run the task as 2–4 parallel attempts, check each one and recommend the best · /boost <task>",
    keywords: ["boost", "attempts", "best of", "parallel", "compare", "worktree"],
  },
  {
    value: "review",
    insertText: "/review ",
    description: "Review a branch, commit or range with a ranked P0–P3 verdict · /review [--parallel | --models p/m,p/m] [branch|commit|range]",
    keywords: ["review", "code review", "branch", "commit", "range", "verdict", "findings"],
  },
  {
    value: "moa",
    insertText: "/moa ",
    description: "Ask several models the same question and synthesize one answer · /moa <question>",
    keywords: ["moa", "mixture", "agents", "models", "compare", "synthesize", "ensemble"],
  },
] as const;
