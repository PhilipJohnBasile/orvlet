// Adaptive first-run setup (row 3023, specs/onboarding.md "Adaptive setup"). Pure: turns the facts the user allowed
// the app to read into visible, editable proposals. Nothing here reads the disk or the network.

export type OnboardingSourceId = "project" | "hardware" | "agents";

export const ONBOARDING_SOURCES: ReadonlyArray<{ id: OnboardingSourceId; label: string; detail: string }> = [
  { id: "project", label: "This project's shape", detail: "File and folder names in the project root, and the dependency names listed in package.json or pyproject.toml. File contents are not read beyond those lists." },
  { id: "hardware", label: "This Mac and its installed models", detail: "Chip, memory size and the local models already installed." },
  { id: "agents", label: "Other agents and editors", detail: "Whether Claude Code, Codex, Cursor or VS Code configuration folders exist. Their contents are not read." },
];

export interface OnboardingFacts {
  /** Root entry names, or null when the source was declined or unavailable. */
  rootEntries: readonly string[] | null;
  /** Dependency names from package.json, and from pyproject.toml / requirements.txt. */
  packageDependencies: readonly string[];
  pythonDependencies: readonly string[];
  hardware: { machine: string | null; memoryGb: number | null; recommendedModel: string | null; installedModels: readonly string[] } | null;
  otherAgents: readonly string[] | null;
}

export interface InferredFact {
  id: string;
  label: string;
  value: string;
  source: OnboardingSourceId | "answer";
  /** Short note on what the fact came from, shown beside it. */
  evidence: string;
}

export interface FollowUpQuestion {
  id: string;
  question: string;
  options: readonly string[];
}

export interface OnboardingProposal {
  facts: InferredFact[];
  questions: FollowUpQuestion[];
}

const ML_DEPENDENCIES = ["torch", "pytorch", "mlx", "mlx-lm", "transformers", "jax", "tensorflow", "numpy", "scikit-learn", "datasets", "accelerate", "lightning"];
const WEB_DEPENDENCIES = ["react", "next", "vue", "svelte", "vite", "express", "tailwindcss", "webpack", "typescript", "astro", "angular"];

export type WorkKind = "ml-research" | "web-development" | "unknown";

export function inferWorkKind(facts: OnboardingFacts): { kind: WorkKind; evidence: string } {
  const entries = facts.rootEntries ?? [];
  const lower = (list: readonly string[]) => list.map((name) => name.toLowerCase().replace(/[<>=~![ ;].*$/u, ""));
  const py = lower(facts.pythonDependencies);
  const js = lower(facts.packageDependencies);
  const mlHits = py.filter((name) => ML_DEPENDENCIES.includes(name));
  const webHits = js.filter((name) => WEB_DEPENDENCIES.includes(name));
  const notebooks = entries.filter((name) => name.endsWith(".ipynb")).length;
  const mlFolders = entries.filter((name) => /^(data|datasets|checkpoints|notebooks|experiments|runs)$/iu.test(name)).length;
  const mlScore = mlHits.length * 2 + notebooks + mlFolders;
  const webScore = webHits.length * 2 + (entries.includes("package.json") ? 1 : 0) + (entries.some((name) => /^(tsconfig\.json|vite\.config\.\w+|next\.config\.\w+)$/u.test(name)) ? 1 : 0);
  if (mlScore === 0 && webScore === 0) return { kind: "unknown", evidence: "No machine learning or web development signals were found in the allowed sources." };
  if (mlScore >= webScore) {
    const bits = [...new Set(mlHits)].slice(0, 3).join(", ");
    return { kind: "ml-research", evidence: `${bits ? `Python dependencies ${bits}` : "Machine learning folders"}${notebooks ? `, ${notebooks} notebook${notebooks === 1 ? "" : "s"}` : ""}.` };
  }
  const bits = [...new Set(webHits)].slice(0, 3).join(", ");
  return { kind: "web-development", evidence: `package.json lists ${bits || "a JavaScript toolchain"}.` };
}

const PROFILES: Record<Exclude<WorkKind, "unknown">, { name: string; persona: string; tools: string; workspace: string }> = {
  "ml-research": {
    name: "Lab Partner",
    persona: "A careful research collaborator: states assumptions, reports exact numbers and seeds, and asks before starting long training runs.",
    tools: "Read files freely; ask before running scripts that train, download datasets or use the GPU.",
    workspace: "Search ignores data/, datasets/ and checkpoints/; notebooks and experiment folders are listed first.",
  },
  "web-development": {
    name: "Pair",
    persona: "A concise pair programmer: prefers small diffs, runs the project's own lint and tests, and explains only what changed.",
    tools: "Read files and run lint and tests freely; ask before installing packages or pushing.",
    workspace: "Search ignores node_modules/, dist/ and build output; the dev server and test scripts are suggested as commands.",
  },
};

const GENERIC = {
  name: "Orvlet",
  persona: "A friendly general assistant: answers directly and asks one short question when something is unclear.",
  tools: "Ask before changing files or running commands.",
  workspace: "Default search and folder behaviour.",
};

/** Proposals for the allowed sources. A declined source contributes nothing; unanswered unknowns become questions. */
export function proposeOnboardingSetup(facts: OnboardingFacts, answers: Readonly<Record<string, string>> = {}): OnboardingProposal {
  const out: InferredFact[] = [];
  const questions: FollowUpQuestion[] = [];
  const inferred = inferWorkKind(facts);
  const projectAllowed = facts.rootEntries !== null;
  let kind: WorkKind = inferred.kind;
  let kindSource: InferredFact["source"] = "project";
  let kindEvidence = inferred.evidence;
  const answered = answers.workKind;
  if (kind === "unknown" && (answered === "ml-research" || answered === "web-development")) {
    kind = answered;
    kindSource = "answer";
    kindEvidence = "You answered this question.";
  }
  if (kind !== "unknown") {
    out.push({ id: "workKind", label: "What you mostly do", value: kind === "ml-research" ? "Machine learning research" : "Web development", source: kindSource, evidence: kindEvidence });
  } else {
    questions.push({ id: "workKind", question: projectAllowed ? "The project did not say what you mostly do. Which fits best?" : "What do you mostly use Orvlet for?", options: ["ml-research", "web-development", "something else"] });
  }
  const profile = kind === "unknown" ? GENERIC : PROFILES[kind];
  const from: InferredFact["source"] = kind === "unknown" ? "answer" : kindSource;
  const profileEvidence = kind === "unknown" ? "No signal yet, so the general defaults are proposed." : `Follows from "${kind === "ml-research" ? "Machine learning research" : "Web development"}".`;
  out.push({ id: "assistantName", label: "Assistant name", value: profile.name, source: from, evidence: profileEvidence });
  out.push({ id: "persona", label: "Assistant persona", value: profile.persona, source: from, evidence: profileEvidence });
  out.push({ id: "tools", label: "Default tools and permissions", value: profile.tools, source: from, evidence: profileEvidence });
  out.push({ id: "workspace", label: "Workspace defaults", value: profile.workspace, source: from, evidence: profileEvidence });
  if (facts.hardware) {
    const hw = facts.hardware;
    if (hw.machine || hw.memoryGb !== null) {
      out.push({ id: "machine", label: "This Mac", value: [hw.machine, hw.memoryGb !== null ? `${hw.memoryGb} GB of memory` : null].filter(Boolean).join(", "), source: "hardware", evidence: "Read locally from this Mac." });
    }
    const installed = hw.installedModels[0];
    if (installed) {
      out.push({ id: "model", label: "Suggested model", value: installed, source: "hardware", evidence: `Already installed on this Mac (${hw.installedModels.length} installed).` });
    } else if (hw.recommendedModel) {
      out.push({ id: "model", label: "Suggested model", value: hw.recommendedModel, source: "hardware", evidence: "Fits this Mac's memory; nothing is downloaded until you confirm it." });
    } else {
      questions.push({ id: "model", question: "No local model fits or is installed. Which do you prefer?", options: ["a cloud model", "a smaller local model"] });
    }
  } else {
    questions.push({ id: "model", question: "Which kind of model do you want to start with?", options: ["a local model", "a cloud model"] });
  }
  if (facts.otherAgents && facts.otherAgents.length > 0) {
    out.push({ id: "otherAgents", label: "Other agents and editors found", value: facts.otherAgents.join(", "), source: "agents", evidence: "Their configuration folders exist; contents were not read." });
  }
  if (answers.model && questions.some((entry) => entry.id === "model")) {
    out.push({ id: "model", label: "Suggested model", value: answers.model, source: "answer", evidence: "You answered this question." });
    return { facts: out, questions: questions.filter((entry) => entry.id !== "model") };
  }
  return { facts: out, questions };
}
