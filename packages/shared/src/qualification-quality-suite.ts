/**
 * Bounded local quality probe suite (rows 1594/1595,
 * specs/predictive-router-and-harness-rows1594-1596.md, "Qualification lanes, tool and quality
 * probes"): a fixed, versioned list of short prompts per task class with deterministic
 * verifiers. Pure: no I/O, clock or randomness. Scores measure only this suite; they are never a
 * general benchmark, and graded output text is never stored — only its hash, by the caller.
 */
import { z } from "zod";

/** Suite ids written by any runner version. v1 stays listed so receipts written before the suite grew still parse. */
export const QUALITY_PROBE_SUITE_IDS = [
  "orvlet-quality-probe-v1",
  "orvlet-quality-probe-v2",
] as const;
/** The suite every new run uses; changing any case requires a new id. */
export const QUALITY_PROBE_SUITE_ID = "orvlet-quality-probe-v2" as const;
/** Greedy output cap per quality prompt. */
export const QUALITY_PROBE_MAX_TOKENS = 96;

export const QUALITY_PROBE_CLASSES = ["coding", "reasoning", "writing", "general"] as const;
export type QualityProbeClass = (typeof QUALITY_PROBE_CLASSES)[number];

export type QualityProbeVerifier =
  | { kind: "answer"; accept: readonly string[] }
  | { kind: "words"; require: readonly string[]; forbid?: readonly string[]; minWords?: number; maxWords?: number };

export interface QualityProbeCase {
  id: string;
  taskClass: QualityProbeClass;
  prompt: string;
  verifier: QualityProbeVerifier;
}

const ONLY = "Reply with only the answer, no explanation.";

/** The versioned suite. Changing any case requires a new suite id. */
export const QUALITY_PROBE_CASES: readonly QualityProbeCase[] = [
  {
    id: "coding-sum-range",
    taskClass: "coding",
    prompt: `What does this Python program print?\n\nprint(sum(range(5)))\n\n${ONLY}`,
    verifier: { kind: "answer", accept: ["10"] },
  },
  {
    id: "coding-list-len",
    taskClass: "coding",
    prompt: `What does this Python program print?\n\nxs = [1, 2, 3]\nxs.append(xs[-1] * 2)\nprint(len(xs), xs[-1])\n\n${ONLY}`,
    verifier: { kind: "answer", accept: ["4 6"] },
  },
  {
    id: "coding-js-typeof",
    taskClass: "coding",
    prompt: `In JavaScript, what is the value of typeof null? ${ONLY}`,
    verifier: { kind: "answer", accept: ["object", '"object"', "'object'"] },
  },
  {
    id: "coding-big-o",
    taskClass: "coding",
    prompt: `What is the worst-case time complexity of binary search on a sorted array of n items, in big-O notation? ${ONLY}`,
    verifier: { kind: "answer", accept: ["o(log n)", "o(logn)", "o(log(n))", "o(log₂ n)", "o(log2 n)"] },
  },
  {
    id: "coding-dict-get",
    taskClass: "coding",
    prompt: `What does this Python program print?\n\nd = {}\nd["a"] = 1\nprint(d.get("b", 0))\n\n${ONLY}`,
    verifier: { kind: "answer", accept: ["0"] },
  },
  {
    id: "coding-string-slice",
    taskClass: "coding",
    prompt: `In Python, what is the value of "orvlet"[1:4]? ${ONLY}`,
    verifier: { kind: "answer", accept: ["rvl", '"rvl"', "'rvl'"] },
  },
  {
    id: "reasoning-apples",
    taskClass: "reasoning",
    prompt: `Sam has 3 boxes with 4 apples each. He gives away 5 apples. How many apples does he have left? ${ONLY}`,
    verifier: { kind: "answer", accept: ["7", "7 apples"] },
  },
  {
    id: "reasoning-day",
    taskClass: "reasoning",
    prompt: `If today is Wednesday, what day of the week will it be 10 days from now? ${ONLY}`,
    verifier: { kind: "answer", accept: ["saturday"] },
  },
  {
    id: "reasoning-tallest",
    taskClass: "reasoning",
    prompt: `Ana is taller than Ben. Ben is taller than Cy. Who is the shortest? ${ONLY}`,
    verifier: { kind: "answer", accept: ["cy"] },
  },
  {
    id: "reasoning-sequence",
    taskClass: "reasoning",
    prompt: `What is the next number in the sequence 2, 6, 12, 20, 30? ${ONLY}`,
    verifier: { kind: "answer", accept: ["42"] },
  },
  {
    id: "reasoning-bat-ball",
    taskClass: "reasoning",
    prompt: `A bat and a ball cost 1.10 dollars together. The bat costs 1.00 dollar more than the ball. How much does the ball cost, in dollars? ${ONLY}`,
    verifier: { kind: "answer", accept: ["0.05", "0.050", ".05", "5 cents", "$0.05"] },
  },
  {
    id: "reasoning-clock-angle",
    taskClass: "reasoning",
    prompt: `What is the angle between the hour and minute hands of a clock at exactly 3:00, in degrees? ${ONLY}`,
    verifier: { kind: "answer", accept: ["90", "90 degrees", "90°"] },
  },
  {
    id: "writing-lantern",
    taskClass: "writing",
    prompt: "Write one sentence of at most 20 words about a harbor at night that uses the word lantern.",
    verifier: { kind: "words", require: ["lantern"], maxWords: 20 },
  },
  {
    id: "writing-window",
    taskClass: "writing",
    prompt: "Write one short sentence about a cat sleeping. Do not use the word dog. Use the word window.",
    verifier: { kind: "words", require: ["window"], forbid: ["dog"], maxWords: 30 },
  },
  {
    id: "writing-three-words",
    taskClass: "writing",
    prompt: "Give a title of exactly three words for a story about a lost key. Reply with only the title.",
    verifier: { kind: "words", require: [], minWords: 3, maxWords: 3 },
  },
  {
    id: "writing-petrichor",
    taskClass: "writing",
    prompt: "Write one sentence of at most 15 words about a garden after rain. Use the word petrichor.",
    verifier: { kind: "words", require: ["petrichor"], maxWords: 15 },
  },
  {
    id: "writing-lighthouse-title",
    taskClass: "writing",
    prompt: "Give a title of exactly four words for a story about a lighthouse. Reply with only the title.",
    verifier: { kind: "words", require: [], minWords: 4, maxWords: 4 },
  },
  {
    id: "general-capital",
    taskClass: "general",
    prompt: `What is the capital city of Japan? ${ONLY}`,
    verifier: { kind: "answer", accept: ["tokyo"] },
  },
  {
    id: "general-planet",
    taskClass: "general",
    prompt: `Which planet in our solar system is known as the Red Planet? ${ONLY}`,
    verifier: { kind: "answer", accept: ["mars"] },
  },
  {
    id: "general-water",
    taskClass: "general",
    prompt: `What is the chemical formula for water? ${ONLY}`,
    verifier: { kind: "answer", accept: ["h2o", "h₂o"] },
  },
  {
    id: "general-largest-ocean",
    taskClass: "general",
    prompt: `Which ocean is the largest on Earth? ${ONLY}`,
    verifier: { kind: "answer", accept: ["pacific", "pacific ocean"] },
  },
  {
    id: "general-hamlet",
    taskClass: "general",
    prompt: `Who wrote the play Hamlet? ${ONLY}`,
    verifier: { kind: "answer", accept: ["william shakespeare", "shakespeare"] },
  },
];

/** Normalized answer form: trimmed, wrapping quotes/backticks/asterisks and one trailing period removed, case-folded. */
export function normalizeQualityAnswer(text: string): string {
  let value = text.trim();
  // Thinking models may emit a closed reasoning block first; only the answer after it is graded.
  const closeThink = value.lastIndexOf("</think>");
  if (closeThink >= 0) value = value.slice(closeThink + "</think>".length).trim();
  for (let pass = 0; pass < 3; pass++) {
    value = value.replace(/^[`"'*]+|[`"'*]+$/gu, "").trim();
    value = value.replace(/\.$/u, "").trim();
  }
  return value.replace(/\s+/gu, " ").toLowerCase();
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}']+/u)
    .filter((word) => word.length > 0);
}

/** Grades one output. Pure and total: any malformed output fails cleanly. */
export function gradeQualityProbeCase(taskCase: QualityProbeCase, output: string): boolean {
  const verifier = taskCase.verifier;
  if (verifier.kind === "answer") {
    const answer = normalizeQualityAnswer(output);
    return verifier.accept.some((accepted) => normalizeQualityAnswer(accepted) === answer);
  }
  const closeThink = output.lastIndexOf("</think>");
  const graded = closeThink >= 0 ? output.slice(closeThink + "</think>".length) : output;
  const list = words(graded);
  if (list.length === 0) return false;
  if (verifier.maxWords !== undefined && list.length > verifier.maxWords) return false;
  if (verifier.minWords !== undefined && list.length < verifier.minWords) return false;
  if (verifier.require.some((word) => !list.includes(word.toLowerCase()))) return false;
  if ((verifier.forbid ?? []).some((word) => list.includes(word.toLowerCase()))) return false;
  return true;
}

export const qualityClassResultSchema = z
  .object({
    passed: z.number().int().nonnegative(),
    total: z.number().int().positive(),
  })
  .strict()
  .refine((value) => value.passed <= value.total, "passed cannot exceed total");
export type QualityClassResult = z.infer<typeof qualityClassResultSchema>;

/**
 * Per-class pass counts from graded case results. A class appears only when every one of its
 * suite cases has a result, so a partially run class is never scored.
 */
export function qualityClassResults(
  results: ReadonlyMap<string, boolean>,
): Partial<Record<QualityProbeClass, QualityClassResult>> {
  const out: Partial<Record<QualityProbeClass, QualityClassResult>> = {};
  for (const taskClass of QUALITY_PROBE_CLASSES) {
    const cases = QUALITY_PROBE_CASES.filter((taskCase) => taskCase.taskClass === taskClass);
    if (cases.length === 0 || cases.some((taskCase) => !results.has(taskCase.id))) continue;
    out[taskClass] = {
      passed: cases.filter((taskCase) => results.get(taskCase.id) === true).length,
      total: cases.length,
    };
  }
  return out;
}

// ── Bounded tool probe (single offered function) ──

export const TOOL_PROBE_PROMPT = "What is the weather in Paris right now? Use the available tool.";
export const TOOL_PROBE_MAX_TOKENS = 128;
/** The one function the tool probe offers, in the OpenAI/Ollama function-tool shape. */
export const TOOL_PROBE_SCHEMA = {
  type: "function",
  function: {
    name: "get_weather",
    description: "Get the current weather for a city.",
    parameters: {
      type: "object",
      properties: { city: { type: "string", description: "City name" } },
      required: ["city"],
    },
  },
} as const;

export interface ToolProbeGrade {
  pass: boolean;
  format?: "structured" | "json" | "pythonic" | "xml";
  reason?: string;
}

function argumentsCity(value: unknown): string | undefined {
  let args = value;
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return undefined;
    }
  }
  if (typeof args !== "object" || args === null) return undefined;
  const city = (args as Record<string, unknown>).city;
  return typeof city === "string" ? city : undefined;
}

function gradeCall(
  name: unknown,
  args: unknown,
  format: NonNullable<ToolProbeGrade["format"]>,
): ToolProbeGrade {
  if (name !== TOOL_PROBE_SCHEMA.function.name) {
    const called = typeof name === "string" ? name.slice(0, 80) : "no function name";
    return { pass: false, format, reason: `called ${called} instead of get_weather` };
  }
  const city = argumentsCity(args);
  if (!city || city.trim().toLowerCase() !== "paris") {
    return { pass: false, format, reason: "get_weather called without city=Paris" };
  }
  return { pass: true, format };
}

/** Grades Ollama's structured `message.tool_calls` (the first call decides). */
export function gradeStructuredToolCalls(toolCalls: unknown): ToolProbeGrade {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
    return { pass: false, reason: "response carried no structured tool call" };
  }
  const first = toolCalls[0] as { function?: { name?: unknown; arguments?: unknown } } | null;
  return gradeCall(first?.function?.name, first?.function?.arguments, "structured");
}

/**
 * Grades raw template output: a JSON object with `name` plus `arguments`/`parameters`, or a
 * pythonic `get_weather(city="Paris")` call. Anything else fails with a reason.
 */
export function gradeTextToolCall(text: string): ToolProbeGrade {
  const closeThink = text.lastIndexOf("</think>");
  const body = closeThink >= 0 ? text.slice(closeThink + "</think>".length) : text;
  for (let start = body.indexOf("{"); start >= 0; start = body.indexOf("{", start + 1)) {
    let depth = 0;
    for (let end = start; end < body.length; end++) {
      const char = body[end];
      if (char === "{") depth++;
      else if (char === "}") {
        depth--;
        if (depth === 0) {
          try {
            const parsed = JSON.parse(body.slice(start, end + 1)) as Record<string, unknown>;
            if (typeof parsed.name === "string") {
              return gradeCall(parsed.name, parsed.arguments ?? parsed.parameters, "json");
            }
          } catch {
            // Not a JSON object; keep scanning.
          }
          break;
        }
      }
    }
  }
  // The Qwen 3.5 and later template: <tool_call><function=NAME><parameter=KEY>value</parameter></function></tool_call>.
  const xmlFunction = body.match(/<function=([A-Za-z_][A-Za-z0-9_]*)>([\s\S]*?)<\/function>/u);
  if (xmlFunction) {
    const args: Record<string, string> = {};
    for (const parameter of (xmlFunction[2] ?? "").matchAll(/<parameter=([A-Za-z_][A-Za-z0-9_]*)>\s*([\s\S]*?)\s*<\/parameter>/gu)) {
      if (parameter[1]) args[parameter[1]] = parameter[2] ?? "";
    }
    return gradeCall(xmlFunction[1], args, "xml");
  }
  const pythonic = body.match(/\b([A-Za-z_][A-Za-z0-9_]*)\(\s*city\s*=\s*["']([^"']+)["']\s*\)/u);
  if (pythonic) return gradeCall(pythonic[1], { city: pythonic[2] }, "pythonic");
  return { pass: false, reason: "output contained no recognizable tool call" };
}
