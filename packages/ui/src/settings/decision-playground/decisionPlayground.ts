// The typed-decision playground's model (specs/decision-playground.md; ledger row 2470): a question
// set with closed options, one prompt for every chosen model, strict parsing of each model's
// answers, the run history and the export snippets. Pure: no I/O and no clock.
export interface DecisionQuestion {
  id: string;
  question: string;
  /** The closed set; the answer must be exactly one of them. */
  options: string[];
}

export interface DecisionAnswer {
  questionId: string;
  /** The matching option, or null when the model's reply was not one of them. */
  choice: string | null;
  /** The model's own words for this question (trimmed, at most 500 characters). */
  raw: string;
  status: "answered" | "invalid" | "error";
  error?: string;
}

export interface DecisionRunModel {
  /** `providerId/modelId`, as the model picker names it. */
  id: string;
  label: string;
}

export interface DecisionRun {
  id: string;
  at: number;
  models: DecisionRunModel[];
  questions: DecisionQuestion[];
  /** Answers by model id, one per question in `questions` order. */
  answers: Record<string, DecisionAnswer[]>;
  durationMs: number;
}

export const DECISION_PLAYGROUND_MAX_QUESTIONS = 20;
export const DECISION_PLAYGROUND_MAX_OPTIONS = 12;
export const DECISION_PLAYGROUND_MAX_HISTORY = 30;

/** Oldest first; the newest run is last. */
export type DecisionHistory = DecisionRun[];

export function decisionMessages(questions: readonly DecisionQuestion[]): Array<{ role: "system" | "user"; content: string }> {
  const system = [
    "You answer a set of typed decisions. Each question has a closed list of options.",
    "Reply with exactly one JSON object and nothing else:",
    '{"answers":[{"id":"<question id>","answer":"<one option, copied exactly>"}]}',
    "Include every question once. Never invent an option and never explain.",
  ].join("\n");
  const lines = ["Answer every question below.", ""];
  for (const question of questions) {
    lines.push(`id: ${question.id}`);
    lines.push(`question: ${question.question}`);
    lines.push(`options: ${question.options.map((option) => JSON.stringify(option)).join(", ")}`);
    lines.push("");
  }
  return [
    { role: "system", content: system },
    { role: "user", content: lines.join("\n").trimEnd() },
  ];
}

function stripFence(text: string): string {
  const withoutThink = text.replace(/<think\b[^>]*>[\s\S]*?<\/think>/giu, "");
  // A model prompted inside a think block often emits only the closing tag; everything before it
  // is reasoning, not the answer.
  const strayClose = /<\/think>/iu.exec(withoutThink);
  const trimmed = (strayClose ? withoutThink.slice(strayClose.index + strayClose[0].length) : withoutThink).trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(trimmed);
  return (fenced?.[1] ?? trimmed).trim();
}

/** One model's reply checked against the closed options; nothing is retried or guessed. */
export function parseDecisionAnswers(reply: string, questions: readonly DecisionQuestion[]): DecisionAnswer[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripFence(reply));
  } catch {
    return questions.map((question) => ({ questionId: question.id, choice: null, raw: "", status: "invalid", error: "The reply was not JSON." }));
  }
  const list = parsed && typeof parsed === "object" ? (parsed as { answers?: unknown }).answers : undefined;
  if (!Array.isArray(list)) {
    return questions.map((question) => ({ questionId: question.id, choice: null, raw: "", status: "invalid", error: "The reply had no answers list." }));
  }
  const byId = new Map<string, unknown>();
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const { id, answer } = entry as { id?: unknown; answer?: unknown };
    if (typeof id === "string" && !byId.has(id)) byId.set(id, answer);
  }
  return questions.map((question) => {
    if (!byId.has(question.id)) {
      return { questionId: question.id, choice: null, raw: "", status: "invalid", error: "The model did not answer this question." };
    }
    const value = byId.get(question.id);
    const raw = typeof value === "string" ? value.trim().slice(0, 500) : JSON.stringify(value ?? "").slice(0, 500);
    const choice = typeof value === "string" ? question.options.find((option) => option === value.trim()) ?? null : null;
    return choice === null
      ? { questionId: question.id, choice: null, raw, status: "invalid", error: "The answer is not one of the options." }
      : { questionId: question.id, choice, raw, status: "answered" };
  });
}

export interface AnswerMovement {
  questionId: string;
  modelId: string;
  previous: string | null;
  current: string | null;
  moved: boolean;
}

/** How each model's answer to each unchanged question moved between two runs. */
export function answerMovement(previous: DecisionRun | null, current: DecisionRun): AnswerMovement[] {
  if (!previous) return [];
  const movements: AnswerMovement[] = [];
  for (const question of current.questions) {
    for (const model of current.models) {
      const before = previous.answers[model.id]?.find((answer) => answer.questionId === question.id)?.choice ?? null;
      const after = current.answers[model.id]?.find((answer) => answer.questionId === question.id)?.choice ?? null;
      movements.push({ questionId: question.id, modelId: model.id, previous: before, current: after, moved: before !== after });
    }
  }
  return movements;
}

/** A run restored into the editor: its questions and its answers, shown without asking a model again. */
export function restoreRun(run: DecisionRun): DecisionRun {
  return structuredClone(run);
}

// ── Exports ────────────────────────────────────────────────────────────────

export function exportCurl(model: DecisionRunModel, questions: readonly DecisionQuestion[]): string {
  const body = {
    model: model.id,
    messages: decisionMessages(questions),
    max_tokens: 1024,
    stream: false,
  };
  return `curl http://127.0.0.1:1234/v1/chat/completions \\\n  -H "Content-Type: application/json" \\\n${model.id.startsWith("orvlet-engine/") ? "" : '  -H "Authorization: Bearer $ORVLET_API_KEY" \\\n'}  -d '${JSON.stringify(body)}'`;
}

export function exportPython(model: DecisionRunModel, questions: readonly DecisionQuestion[]): string {
  const body = { model: model.id, messages: decisionMessages(questions), max_tokens: 1024 };
  return [
    "import json, os, urllib.request",
    "",
    `payload = json.loads(${JSON.stringify(JSON.stringify(body))})`,
    'request = urllib.request.Request("http://127.0.0.1:1234/v1/chat/completions", data=json.dumps(payload).encode(), headers={"Content-Type": "application/json", **({"Authorization": f"Bearer {os.environ[\'ORVLET_API_KEY\']}"} if os.environ.get("ORVLET_API_KEY") else {})})',
    "with urllib.request.urlopen(request, timeout=120) as response:",
    '    print(json.load(response)["choices"][0]["message"]["content"])',
  ].join("\n");
}

/** An MCP client configuration that gives another client Orvlet's own tools (specs/mcp-server-mode.md). */
export function exportMcpConfig(): string {
  return JSON.stringify(
    {
      mcpServers: {
        orvlet: {
          command: "orvlet",
          args: ["mcp", "serve"],
        },
      },
    },
    null,
    2,
  );
}

/** A selection for `generateWorkspaceText` from `providerId/modelId`. */
export function selectionOf(model: DecisionRunModel): { providerId: string; modelId: string } {
  const slash = model.id.indexOf("/");
  return { providerId: model.id.slice(0, slash), modelId: model.id.slice(slash + 1) };
}
