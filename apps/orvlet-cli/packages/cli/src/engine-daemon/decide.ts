// `orvlet engine ask|classify|score` (specs/persistent-provider-hosts.md, "Decision models from the command line"): one typed
// System One decision (`POST /v1/systemone`) through the daemon's keeper; the engine token never reaches this process.
import { orvletEngineStatusSchema } from "@orvlet/shared/orvlet-engine";
import type { ModelCommandContext } from "./model-commands.js";
import type { Parsed } from "./args.js";

const DECIDE_TIMEOUT_MS = 5 * 60_000;

/** The control `decide` params for a parsed command. Pure. */
export function decideParams(parsed: Parsed, model: string, state: string): Record<string, unknown> {
  const instructions = parsed.instructions ?? "Decide from the text.";
  if (parsed.command === "ask") return { model, state, questions: { answer: { type: "noul", instructions: parsed.question } } };
  if (parsed.command === "classify") return { model, state, questions: { answer: { type: "choice", instructions, criteria: Object.fromEntries((parsed.labels ?? []).map((label) => [label, null])) } } };
  return { model, state, questions: { answer: { type: "score", instructions, criteria: parsed.levels ?? [] } } };
}

interface Answer { type?: string; choice?: string; noul?: number; score?: number; probabilities?: Record<string, number>; confidence?: number; legend?: Record<string, string> }

/** One readable block for a decision answer. Pure. */
export function formatDecision(parsed: Parsed, answer: Answer): string {
  const percent = (value: number) => `${(value * 100).toFixed(1)}%`;
  if (answer.type === "noul" && typeof answer.noul === "number") return `${answer.noul >= 0.5 ? "yes" : "no"}: probability of yes ${percent(answer.noul)}`;
  const distribution = Object.entries(answer.probabilities ?? {}).map(([name, value]) => `  ${answer.legend?.[name] ?? name}: ${percent(value)}`).join("\n");
  const confidence = typeof answer.confidence === "number" ? `\nconfidence ${answer.confidence.toFixed(3)} (concentration of the distribution, not accuracy)` : "";
  if (answer.type === "choice") return `${answer.choice}\n${distribution}${confidence}`;
  const level = typeof answer.score === "number" ? Math.round(answer.score) : 0;
  return `${parsed.levels?.[level] ?? level} (expected level ${answer.score?.toFixed(2)})\n${distribution}${confidence}`;
}

async function readStdin(stdin: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString("utf8").trim();
}

export async function runDecisionCommand(context: ModelCommandContext): Promise<number> {
  const { parsed } = context;
  const state = parsed.text ?? (context.stdin.isTTY ? "" : await readStdin(context.stdin));
  if (!state.trim()) {
    context.stderr.write("Give the text with --text or on stdin.\n");
    return 2;
  }
  const result = await context.withControl(async (control) => {
    let model = parsed.model;
    if (!model) {
      const status = orvletEngineStatusSchema.safeParse(await control.request("status", undefined, 5_000));
      model = status.success ? (status.data.model?.alias ?? status.data.model?.id ?? undefined) : undefined;
      if (!model) throw new Error(`No model is loaded. Name one: orvlet engine ${parsed.command} <model> ... (orvlet engine ls lists them).`);
    }
    return { model, reply: (await control.request("decide", decideParams(parsed, model, state), DECIDE_TIMEOUT_MS)) as { answers?: { answer?: Answer }; orvlet?: unknown; usage?: unknown } };
  });
  if (!result.ok) return result.code;
  const answer = result.value.reply.answers?.answer;
  if (!answer) {
    context.stderr.write("The engine returned no answer.\n");
    return 1;
  }
  context.stdout.write(parsed.json ? `${JSON.stringify({ model: result.value.model, answer, usage: result.value.reply.usage, orvlet: result.value.reply.orvlet })}\n` : `${formatDecision(parsed, answer)}\n`);
  return 0;
}
