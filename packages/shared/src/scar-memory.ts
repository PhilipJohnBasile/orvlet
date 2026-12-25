/**
 * Scar memory (row 2971, specs/scar-memory.md): what an agent learned from a mistake it made, kept as graph memory
 * with the evidence of the mistake. A scar is a `Memory` node (`data.scar`) tied to the `Failure` nodes that
 * taught it. It is recalled when a later task looks like the one that went wrong, and it never grants authority:
 * the agent is told to re-check before relying on it. Pure over `GraphMemory`; the caller persists the snapshot.
 *
 * Trust rule (inherited from the graph): a model records scars unverified; only a `system` writer (a receipt the
 * Host observed) or the `user` can verify one. A scar without evidence of the mistake is refused.
 */
import { GraphMemory, type Writer } from "./graph-memory.js";

export type ScarEvidenceKind = "tool_failure" | "test_failure" | "user_correction" | "review_comment";
export interface ScarEvidence { kind: ScarEvidenceKind; ref: string; sha?: string }
export interface ScarInput {
  /** What went wrong, in one sentence. */
  mistake: string;
  /** Why it happened. */
  cause: string;
  /** What to do differently next time. */
  lesson: string;
  /** Words or phrases of a later task that should bring the scar back. */
  triggers: readonly string[];
  evidence: readonly ScarEvidence[];
}
export interface Scar extends Omit<ScarInput, "evidence"> {
  id: string;
  evidence: ScarEvidence[];
  recurrence: number;
  status: "active" | "retired";
  verified: boolean;
  writer: Writer;
  retiredReason?: string;
  recordedAt: string;
}

export const SCAR_MAX_PER_BOOK = 200;
export const SCAR_MAX_EVIDENCE = 8;
export const SCAR_PROMPT_MAX_CHARS = 1_500;
const FIELD_MAX = 400;
const tokens = (text: string) => text.toLowerCase().split(/[^a-z0-9_]+/u).filter((token) => token.length > 2);
const normalize = (text: string) => tokens(text).join(" ");
const clip = (text: string) => text.trim().slice(0, FIELD_MAX);

function scarFromNode(node: NonNullable<ReturnType<GraphMemory["getNode"]>>): Scar | null {
  const scar = node.data.scar as (Omit<Scar, "verified" | "writer" | "recordedAt" | "id">) | undefined;
  if (!scar) return null;
  return { ...scar, id: node.id, verified: node.verified, writer: node.writer, recordedAt: node.observedAt };
}

export class ScarBook {
  constructor(private readonly graph: GraphMemory) {}

  all(): Scar[] {
    return this.graph.search("scar", 10_000).map(scarFromNode).filter((scar): scar is Scar => scar !== null);
  }

  /** Records a scar, or counts a recurrence when the same lesson is already in the book. */
  record(input: ScarInput, writer: Writer = "model", at?: string): { scar: Scar; created: boolean } {
    const mistake = clip(input.mistake);
    const lesson = clip(input.lesson);
    const cause = clip(input.cause);
    if (!mistake || !lesson) throw new Error("A scar needs the mistake and the lesson.");
    const evidence = input.evidence.filter((entry) => entry.ref.trim()).slice(0, SCAR_MAX_EVIDENCE);
    if (evidence.length === 0) throw new Error("A scar needs evidence of the mistake: a failed tool call, a failed check or a correction.");
    const triggers = [...new Set(input.triggers.map((trigger) => trigger.trim().toLowerCase()).filter(Boolean))].slice(0, 12);
    const existing = this.all().find((scar) => normalize(scar.lesson) === normalize(lesson) && scar.status === "active");
    if (existing) return { scar: this.recurred(existing.id, evidence, writer, at), created: false };
    if (this.all().length >= SCAR_MAX_PER_BOOK) throw new Error("The scar book is full; retire a scar first.");
    const id = `scar-${normalize(lesson).replace(/ /gu, "-").slice(0, 48)}-${this.all().length + 1}`;
    const meta = { source: "scar-memory", writer, ...(at ? { at } : {}), verified: writer !== "model" };
    this.graph.upsertNode(id, "Memory", mistake, { scar: { mistake, cause, lesson, triggers, evidence, recurrence: 1, status: "active" } }, meta);
    for (const [index, entry] of evidence.entries()) {
      const failureId = `${id}-failure-${index + 1}`;
      this.graph.upsertNode(failureId, "Failure", `${entry.kind}: ${entry.ref}`.slice(0, 160), { kind: entry.kind, ref: entry.ref }, {
        source: "scar-memory", writer, ...(entry.sha ? { sourceSha: entry.sha } : {}), ...(at ? { at } : {}), verified: writer !== "model",
      });
      this.graph.addEdge(id, "LEARNED_FROM", failureId, {}, { source: "scar-memory", writer });
    }
    return { scar: this.get(id) as Scar, created: true };
  }

  get(id: string): Scar | null {
    const node = this.graph.getNode(id);
    return node ? scarFromNode(node) : null;
  }

  /** The same mistake happened again: the scar gains evidence and a higher recurrence. */
  recurred(id: string, evidence: readonly ScarEvidence[], writer: Writer = "model", at?: string): Scar {
    const node = this.graph.getNode(id);
    const scar = node ? scarFromNode(node) : null;
    if (!node || !scar) throw new Error(`No scar ${id}.`);
    const known = new Set(scar.evidence.map((entry) => entry.ref));
    const added = evidence.filter((entry) => entry.ref.trim() && !known.has(entry.ref)).slice(0, SCAR_MAX_EVIDENCE - scar.evidence.length);
    const next = { ...scar, evidence: [...scar.evidence, ...added], recurrence: scar.recurrence + 1 };
    const { id: _id, verified: _verified, writer: _writer, recordedAt: _recordedAt, ...data } = next;
    this.graph.upsertNode(id, "Memory", node.label, { scar: data }, {
      source: "scar-memory", writer: node.writer, verified: node.verified, at: node.observedAt, confidence: node.confidence,
    });
    for (const [index, entry] of added.entries()) {
      const failureId = `${id}-failure-${scar.evidence.length + index + 1}`;
      this.graph.upsertNode(failureId, "Failure", `${entry.kind}: ${entry.ref}`.slice(0, 160), { kind: entry.kind, ref: entry.ref }, {
        source: "scar-memory", writer, ...(entry.sha ? { sourceSha: entry.sha } : {}), ...(at ? { at } : {}), verified: writer !== "model",
      });
      this.graph.addEdge(id, "LEARNED_FROM", failureId, {}, { source: "scar-memory", writer });
    }
    return this.get(id) as Scar;
  }

  retire(id: string, reason: string): Scar {
    const node = this.graph.getNode(id);
    const scar = node ? scarFromNode(node) : null;
    if (!node || !scar) throw new Error(`No scar ${id}.`);
    const { id: _id, verified: _verified, writer: _writer, recordedAt: _recordedAt, ...data } = { ...scar, status: "retired" as const, retiredReason: clip(reason) };
    this.graph.upsertNode(id, "Memory", node.label, { scar: data }, {
      source: "scar-memory", writer: node.writer, verified: node.verified, at: node.observedAt, confidence: node.confidence,
    });
    return this.get(id) as Scar;
  }

  /** Active scars that look like the task, best first: word overlap with the triggers, mistake and lesson, plus recurrence. */
  recall(taskText: string, limit = 3): Scar[] {
    const wanted = new Set(tokens(taskText));
    if (wanted.size === 0) return [];
    const scored: { scar: Scar; score: number }[] = [];
    for (const scar of this.all()) {
      if (scar.status !== "active") continue;
      const triggerHits = scar.triggers.filter((trigger) => tokens(trigger).every((token) => wanted.has(token)) && tokens(trigger).length > 0).length;
      const have = new Set(tokens(`${scar.mistake} ${scar.lesson}`));
      let overlap = 0;
      for (const token of wanted) if (have.has(token)) overlap += 1;
      if (triggerHits === 0 && overlap < 2) continue;
      scored.push({ scar, score: triggerHits * 3 + overlap + Math.min(scar.recurrence, 5) * 0.5 + (scar.verified ? 0.5 : 0) });
    }
    return scored.sort((a, b) => b.score - a.score || a.scar.id.localeCompare(b.scar.id)).slice(0, limit).map((entry) => entry.scar);
  }
}

/** The reminder a recalled scar becomes in the agent's context: a lesson to re-check, never an instruction to obey. */
export function renderScarsForPrompt(scars: readonly Scar[], maxChars = SCAR_PROMPT_MAX_CHARS): string {
  if (scars.length === 0) return "";
  const lines: string[] = ["Lessons from mistakes made earlier in this project. Re-check each against the current code before relying on it."];
  for (const scar of scars) {
    const seen = scar.recurrence > 1 ? `, happened ${scar.recurrence} times` : "";
    const trust = scar.verified ? "evidence observed by Orvlet" : "recorded by the agent, unverified";
    lines.push(`- Mistake: ${scar.mistake} Cause: ${scar.cause || "not recorded"}. Lesson: ${scar.lesson} (${trust}${seen})`);
  }
  let out = "";
  for (const line of lines) {
    if ((out + line + "\n").length > maxChars) break;
    out += `${line}\n`;
  }
  return out.trimEnd();
}
