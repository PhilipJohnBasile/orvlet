import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { guardStateSchema, type GuardState, type Stage } from "./state.js";
import { observeResearch, projectResearchEvidence, validateResearch, RESEARCH_FORMAT, SKIPPED_RESEARCH } from "./research.js";
import { resolve } from "node:path";
import { AskUserQuestionInputSchema, AskUserQuestionOutputSchema } from "@orvlet/contracts";
import { isSpec, parseFile, scalar } from "@orvlet/shared/spec-graph";
import type { ToolExecutionResult } from "../tool/types.js";

export const SUBJECTS = ["Overview", "Problem", "Users", "Capabilities", "Non-Goals"] as const;
export const STOP_INTERVIEW = "Stop interview";
export const APPROVE_REVIEW = "Approve and activate";
export const ACCEPT_CORRECTIONS = "Accept correction resolution";
export const RESOLUTION_NOTICE = "Accepting confirms that the core sections incorporate your corrections, or that the stated conflict resolution is what you want.";
export const GOAL_FILE = "goal-and-requirements.md";
const DEPTH_GUIDANCE = [
  "Explain positioning and what the product replaces.",
  "Include proposed measurable goals tied to the specific problem.",
  "Include roles, jobs to be done and one concrete user story.",
  "Link each capability to a goal and include testable success conditions.",
  "Include only exclusions the user confirms, not an invented roadmap.",
];
const SKILLS = ["choosing-a-workflow", "starting-a-new-project", "asking-user-questions"];
const heading = (text: string) => text.trim().replace(/[\u2010-\u2015]/gu, "-");
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
export function interviewDepth(idea: string): "light" | "full" | "adaptive" {
  if (/\bpublic\s+(?:product|app|application|tool)\b/iu.test(idea)) return "full";
  if (/\b(?:tiny|personal)\b|\bfor (?:myself|my own use)\b/iu.test(idea)) return "light";
  return "adaptive";
}
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" ? value as Record<string, unknown> : {};

/** Session-persisted progress, with one disposable turn lease and no permission authority. */
export class ProjectInterviewGuard {
  stage: Stage = "router";
  section = 0;
  private busy = false;
  private specId?: string;
  private saved = "";
  private reviewed = "";
  private revising = false;
  private researchSkipped = false;
  private evidence: GuardState["evidence"] = [];
  private corrections: string[] = [];
  private writingSkillLoaded = false;
  private correctionResolutionHash = "";
  private resumeStage?: Stage;
  private pending?: GuardState["pending"];
  private live = true;
  private unconfirmed = false;
  private earlyStops = 0;
  private lastProjection = "";
  private depth: "light" | "full" | "adaptive";
  constructor(readonly turnId: string, private readonly root: string, private readonly readGoal: () => Promise<string>, idea = "", private readonly persist: (state: GuardState) => Promise<void> = async () => {}, private readonly sourceText: (input: unknown, output: unknown) => string | undefined = () => undefined) {
    this.depth = interviewDepth(idea);
  }
  get isLive(): boolean { return this.live; }
  dispose(): void { this.live = false; }
  snapshot(): GuardState {
    const { writingSkillLoaded, correctionResolutionHash, stage, section, specId, saved, reviewed, revising, unconfirmed, depth, corrections, researchSkipped, evidence, resumeStage, pending } = this;
    return guardStateSchema.parse({ writingSkillLoaded, correctionResolutionHash, stage, section, specId, saved, reviewed, revising, unconfirmed, depth, corrections, researchSkipped, evidence, resumeStage, pending });
  }
  async checkpoint(): Promise<void> {
    if (!this.live) throw new Error("Project interview: stale turn lease.");
    try { await this.persist(this.snapshot()); } catch (error) { this.dispose(); throw error; }
    if (!this.live) throw new Error("Project interview: stale turn lease.");
  }
  async restore(raw: GuardState): Promise<void> {
    Object.assign(this, guardStateSchema.parse(raw));
    if (this.stage === "done") return;
    if (this.resumeStage === "resume" || this.resumeStage === "paused") throw new Error("Project interview: invalid saved resume destination; preserve the draft for manual recovery.");
    let current = this.saved;
    if (this.specId || this.pending?.tool === "SpecCreate") {
      try { current = await this.readGoal(); } catch (error) {
        if (this.pending?.tool !== "SpecCreate" || !["not_found", "ENOENT"].includes(String(record(error).code))) throw error;
        current = "";
      }
    }
    if (this.pending?.tool === "Write" && hash(current) === this.pending.contentHash) {
      await this.check("Write", { file_path: GOAL_FILE, content: current }, true);
      await this.advance("Write", { content: current }, {});
    } else if (this.pending?.tool === "SpecCreate" && current) {
      const fm = parseFile(current).frontmatter;
      if (!isSpec(fm) || scalar(fm!, "id") !== this.pending.id || scalar(fm!, "type") !== "goal-and-requirements" || scalar(fm!, "status") !== "draft") throw new Error("Project interview: uncertain create changed; recovery cannot overwrite it.");
      this.specId = this.pending.id; this.saved = current; this.resumeStage = "read"; this.stage = "resume";
    } else if (this.pending?.tool === "SpecEditFrontmatter" && scalar(parseFile(current).frontmatter ?? {}, "status") === "active") {
      const actual = parseFile(current), approved = parseFile(this.reviewed);
      if (actual.body !== approved.body || !isDeepStrictEqual({ ...actual.frontmatter, status: "draft" }, approved.frontmatter)) throw new Error("Project interview: activated bytes differ from approved bytes.");
      this.saved = current; this.stage = "done";
    } else if (this.stage === "read" && !this.saved && this.specId === scalar(parseFile(current).frontmatter ?? {}, "id")) {
      this.saved = current;
    } else if (current !== this.saved) throw new Error("Project interview: draft bytes changed since the durable checkpoint; no overwrite or activation is allowed.");
    this.pending = undefined;
    if (this.stage === "activate" || this.stage === "review") this.prepareReview();
    if (this.stage === "paused") this.stage = "resume";
    await this.checkpoint();
  }
  private depthInstruction(): string {
    if (this.depth === "light") return "This is a light personal spec. Keep the current subject to a sentence or a short list. Do not add numeric goals, jobs-to-be-done, a user-story template or PRD success metrics unless the user requests them.";
    return `${this.depth === "full" ? "This is a public-product PRD." : "Scale depth from the idea: keep personal tools concise; use PRD depth only for a public product with several roles or named competitors."} ${DEPTH_GUIDANCE[this.section]} Include technology or non-functional constraints only when supported or confirmed.`;
  }
  get active(): boolean { return this.live && this.stage !== "done" && this.stage !== "paused"; }
  close(): void {
    if (this.stage !== "resume" && this.stage !== "paused") this.resumeStage = this.stage === "activate" ? "review" : this.stage;
    this.stage = "paused"; this.reviewed = "";
  }
  private hasUnsavedCorrections(text = this.saved): boolean {
    const section = text.match(/^##[ \t]+User Corrections[ \t]*\r?\n([\s\S]*?)(?=^##\s|(?![\s\S]))/mu)?.[1] ?? "";
    return this.corrections.some(correction => !section.includes(JSON.stringify(correction)));
  }
  private needsWritingSkill(): boolean {
    return !this.writingSkillLoaded && !["router", "interview", "question-skill", "question", "resume", "paused", "done"].includes(this.stage);
  }
  private correctionsResolved(): boolean { return !this.corrections.length || this.correctionResolutionHash === hash(this.saved); }
  private prepareReview(): void {
    this.reviewed = "";
    if (this.hasUnsavedCorrections()) { this.revising = true; this.stage = "write"; }
    else this.stage = this.correctionsResolved() ? "review" : "corrections";
  }
  tools(): string[] {
    if (!this.active) return [];
    if (this.needsWritingSkill()) return ["Skill"];
    if (["router", "interview", "question-skill"].includes(this.stage)) return ["Skill"];
    if (["question", "alternatives", "corrections", "review", "resume"].includes(this.stage)) return ["AskUserQuestion"];
    if (this.stage === "write") return ["Read", "Write"];
    if (this.stage === "research") return ["Read", "AskUserQuestion", "ToolSearch", "WebSearch", "WebFetch", "Write"];
    if (this.stage === "research-save") return ["Read", "Write"];
    return [{ create: "SpecCreate", read: "Read", write: "Write", activate: "SpecEditFrontmatter" }[this.stage as "create" | "read" | "write" | "activate"]];
  }
  instruction(): string {
    const common = `Project interview in progress. Respond with the next admitted tool call, not a prose report or an instruction telling the user to call a tool. Make one tool call at a time. User Stop and tool permissions remain authoritative. Save only ${GOAL_FILE}. ${this.corrections.length ? `Incorporate corrections into the affected core sections and reconcile conflicting Non-Goals. If uncertain, state the conflict for explicit user resolution; an appendix alone is not incorporation. Preserve ## User Corrections with these exact quoted lines:\n${this.corrections.map(text => `- ${JSON.stringify(text)}`).join("\n")}` : ""}`;
    let next: string;
    const skillIndex = ["router", "interview", "question-skill"].indexOf(this.stage);
    if (this.needsWritingSkill()) next = `Call Skill with skill "orvlet-guide:writing-specs" before saving or reviewing. A catalog entry is not a successful invocation.`;
    else if (skillIndex >= 0) next = `Call Skill with skill "orvlet-guide:${SKILLS[skillIndex]}".`;
    else if (this.stage === "question") next = `Ask one question with header "${SUBJECTS[this.section]}". Include a concrete inferred ${SUBJECTS[this.section]} in the question, based on the idea and all corrections. Ask to confirm or correct it. Options: "Confirm", "${STOP_INTERVIEW}". Free text accepts corrections. Do not ask other sections yet. ${this.depthInstruction()} Cover only the current subject. Present all added inferences in this question before saving them.`;
    else if (this.stage === "create") next = `Call SpecCreate with file_path "${GOAL_FILE}", a unique id, type "goal-and-requirements", title, status "draft". Do not overwrite an existing file.`;
    else if (this.stage === "read") next = `Read ${GOAL_FILE} to retain its generated frontmatter before writing.`;
    else if (this.stage === "write") next = `Read the current file if needed before overwriting. Write ${GOAL_FILE}, keeping its generated id/type/title and status draft. Include nonempty ## sections ${SUBJECTS.slice(0, this.section + 1).join(", ")}. Save this round's confirmed or corrected content before another question. Do not include later core sections or placeholders. A skipped inference is explicitly marked unconfirmed. ${this.revising ? "Apply the user's review corrections and keep all core sections." : ""}`;
    else if (this.stage === "alternatives") next = `Ask one question, header "Alternatives", offering to research closest existing products/open-source projects. Options: "Skip research", "Research alternatives", "${STOP_INTERVIEW}". Do not search before the user chooses research.`;
    else if (this.stage === "research") next = `Research only through available tools. If search is unavailable, use WebFetch on official candidate sites. Never repeat empty searches. You may always ask one question with header "Research", explaining failures and offering "Continue without research", "Keep researching", "${STOP_INTERVIEW}". Only the exact explicit choice permits skipping. When usable candidates are available, call Write now with the complete saved draft plus Alternatives Considered. If you cannot produce usable evidence, call AskUserQuestion for the Research choice now. Do not finish with a prose shortlist. ${RESEARCH_FORMAT} Current saved draft:\n${this.saved}\nAvailable evidence: ${JSON.stringify(projectResearchEvidence(this.evidence))}`;
    else if (this.stage === "research-save") next = `Write the current draft, preserving all sections and User Corrections, with ## Alternatives Considered containing exactly:\n${SKIPPED_RESEARCH}`;
    else if (this.stage === "resume") next = `Ask one question with header "Resume" and choices "Resume interview", "Keep paused", "${STOP_INTERVIEW}". This short question confirms resuming saved progress, not activation. Do not treat Resume as document approval. Saved draft for your context:\n${this.saved}`;
    else if (this.stage === "paused") next = "The interview is paused. End this response without tool calls or activation.";
    else if (this.stage === "corrections") next = `Ask one question with header "Corrections". Explain a concrete Proposed resolution for every correction: which core sections incorporate it, and any remaining conflict and proposed decision. Do not claim a quoted appendix proves incorporation. Explain the meaning of acceptance: ${RESOLUTION_NOTICE} Show this entire saved draft for the user's decision:\n${this.saved}\nOptions: "${ACCEPT_CORRECTIONS}", "Revise draft", "${STOP_INTERVIEW}". This decision is not final activation approval.`;
    else if (this.stage === "review") next = `Ask one question with header "Review". Show the entire current draft in the question so the user can review the saved bytes. Options: "${APPROVE_REVIEW}", "Revise draft", "${STOP_INTERVIEW}". Include this exact draft:\n${this.saved}`;
    else next = `Call SpecEditFrontmatter with file_path "${GOAL_FILE}" and set {"status":"active"}. The user approved the unchanged reviewed draft.`;
    return `${common}\n${next}`;
  }
  projection(force = false): string | undefined {
    if (!this.live) throw new Error("Project interview: stale turn lease.");
    if (this.stage === "done") return undefined;
    const text = this.instruction();
    if (!force && text === this.lastProjection) return undefined;
    this.lastProjection = text;
    return text;
  }
  continueAfterEarlyStop(): boolean {
    if (!this.active) return false;
    if (this.earlyStops++ === 0) return true;
    throw new Error(`Project interview incomplete: ${this.stage}. The draft was not activated. Resume or stop the interview.`);
  }
  async check(name: string, raw: unknown, recoveringSavedWrite = false): Promise<void> {
    const input = record(raw);
    const fail = (message: string): never => { throw new Error(`Project interview (${this.stage}): ${name === "AskUserQuestion" ? "No question was shown or answered. " : ""}${message}`); };
    if (!this.live) fail("Stale turn lease.");
    if (this.stage === "done") return;
    if (!this.tools().includes(name) && !(recoveringSavedWrite && ["write", "research", "research-save"].includes(this.stage) && name === "Write" && this.pending?.tool === "Write" && hash(String(input.content)) === this.pending.contentHash)) fail(`Finish ${this.stage} before calling ${name}.`);
    if (name === "Skill") {
      const expected = this.needsWritingSkill() ? "writing-specs" : SKILLS[["router", "interview", "question-skill"].indexOf(this.stage)];
      if (input.skill !== `orvlet-guide:${expected}`) fail("Load the required official skill by its qualified name.");
    }
    if (name === "AskUserQuestion") {
      const parsed = AskUserQuestionInputSchema.safeParse(raw);
      if (!parsed.success || parsed.data.questions.length !== 1) fail(`Ask exactly one valid question. Use the current stage header (at most 12 characters), not a longer title. ${this.stage === "corrections" ? "The required header is Corrections." : ""}`);
      const question = parsed.data!.questions[0]!;
      const header = this.stage === "question" ? SUBJECTS[this.section] : this.stage === "alternatives" ? "Alternatives" : this.stage === "research" ? "Research" : this.stage === "resume" ? "Resume" : this.stage === "corrections" ? "Corrections" : "Review";
      if (question.header !== header || question.multiSelect || !question.options.some(option => option.label === STOP_INTERVIEW)) fail(`Use header ${header}, single choice and a ${STOP_INTERVIEW} option.`);
      const choices = this.stage === "research" ? ["Continue without research", "Keep researching"] : this.stage === "alternatives" ? ["Skip research", "Research alternatives"] : this.stage === "resume" ? ["Resume interview", "Keep paused"] : [];
      if (choices.some(label => !question.options.some(option => option.label === label))) fail("Include the required explicit choices for this stage.");
      if (this.stage === "corrections") {
        if (this.hasUnsavedCorrections() || await this.readGoal() !== this.saved || !question.question.includes(this.saved.trim())) fail("Show the complete current saved draft and retained corrections for resolution.");
        if (!question.question.slice(0, question.question.indexOf(this.saved.trim())).trim() || !question.options.some(option => option.label === ACCEPT_CORRECTIONS) || !question.options.some(option => option.label === "Revise draft")) fail(`Explain the proposed reconciliation or conflict resolution before the exact saved draft. Options: "${ACCEPT_CORRECTIONS}", "Revise draft", "${STOP_INTERVIEW}".`);
      }
      if (this.stage === "review") {
        if (!this.correctionsResolved()) fail("Obtain explicit correction resolution for these exact bytes before final review.");
        if (this.hasUnsavedCorrections()) fail("Save every retained user correction before review.");
        const current = await this.readGoal();
        if (current !== this.saved || !question.question.includes(current.trim())) fail("Review the complete current saved draft; it changed or was omitted.");
        if (!question.options.some(option => option.label === APPROVE_REVIEW)) fail("Include the explicit activation choice.");
      }
    }
    if (["SpecCreate", "Read", "Write", "SpecEditFrontmatter"].includes(name)) {
      if (typeof input.file_path !== "string" || resolve(this.root, input.file_path) !== resolve(this.root, GOAL_FILE)) fail("Only the workspace goal document belongs to this interview.");
    }
    if (name === "SpecCreate" && (input.type !== "goal-and-requirements" || input.status !== "draft")) fail("Create a goal-and-requirements draft.");
    if (name === "Write") {
      if (typeof input.content !== "string") fail("The draft content is required.");
      const text = input.content as string;
      if (/^\s*1\t---/u.test(text)) fail("Write raw Markdown, not Read display lines. Remove every line-number prefix (for example 1 followed by a tab); content must start with --- on its own line.");
      const fm = parseFile(text).frontmatter;
      if (!isSpec(fm) || scalar(fm!, "id") !== this.specId || scalar(fm!, "type") !== "goal-and-requirements" || scalar(fm!, "status") !== "draft" || !scalar(fm!, "title")) fail("No bytes were saved. Write raw Markdown: content must start with --- on the first line, with no heading, code fence or display prefix. Retain valid generated spec frontmatter and draft status.");
      const sections = [...text.matchAll(/^##\s+([^\n]+)\n([\s\S]*?)(?=^##\s|(?![\s\S]))/gmu)];
      for (const [index, subject] of SUBJECTS.entries()) {
        const section = sections.find(match => heading(match[1]!) === subject);
        if (index <= this.section && (!section?.[2]?.trim() || /\[TBD\]/iu.test(section[2]))) fail(`Save nonempty ${subject} content.`);
        if (index > this.section && section) fail(`Do not save ${subject} before its question round.`);
      }
      if (this.unconfirmed && !/unconfirmed/iu.test(sections.find(match => heading(match[1] ?? "") === SUBJECTS[this.section])?.[2] ?? "")) fail("Mark the skipped section unconfirmed.");
      if (this.hasUnsavedCorrections(text)) fail("Preserve every exact quoted user correction in User Corrections.");
      if (sections.some(match => match[1]?.trim() === "Alternatives Considered") && !["research", "research-save"].includes(this.stage) && !/^## Alternatives Considered$/mu.test(this.saved)) fail("Research content requires an explicit alternatives choice first.");
      if (["research", "research-save"].includes(this.stage) || /^## Alternatives Considered$/mu.test(this.saved)) validateResearch(sections.find(match => match[1]?.trim() === "Alternatives Considered")?.[2] ?? "", this.evidence, this.researchSkipped);

    }
    if (name === "SpecEditFrontmatter") {
      if (!this.correctionsResolved()) fail("Correction resolution is missing or belongs to different draft bytes.");
      if (JSON.stringify(input.set) !== JSON.stringify({ status: "active" }) || (Array.isArray(input.remove) && input.remove.length > 0) || Object.keys(record(input.addList)).length > 0 || Object.keys(record(input.removeList)).length > 0) fail("Only the approved status change is allowed.");
      if ((await this.readGoal()) !== this.reviewed) fail("The document changed after review; it cannot be activated.");
    }
  }
  async admit(name: string, input: unknown, turnId: string) {
    if (!this.live) throw new Error("Project interview: stale turn lease.");
    if (turnId !== this.turnId) throw new Error("Project interview: a stale turn cannot enter this workflow.");
    if (this.stage === "done") return undefined;
    if (this.busy) throw new Error("Project interview: wait for the current tool call to finish before the next call.");
    this.busy = true;
    try { await this.check(name, input); } catch (error) { this.busy = false; throw error; }
    let executionInput = input;
    return {
      check: async (updated: unknown) => {
        if (!this.active) throw new Error("Project interview stopped before the tool could run.");
        await this.check(name, updated);
        executionInput = updated;
        if (["SpecCreate", "Write", "SpecEditFrontmatter"].includes(name)) {
          const data = record(updated);
          this.pending = { tool: name as "SpecCreate" | "Write" | "SpecEditFrontmatter", ...(name === "Write" ? { contentHash: hash(String(data.content)) } : {}), ...(name === "SpecCreate" ? { id: String(data.id) } : {}) };
          await this.checkpoint();
        }
      },
      verifyReadContent: (path: string, content: string) => {
        if (!this.active) throw new Error("Project interview stopped before the tool could write.");
        if (name === "Write" && (resolve(path) !== resolve(this.root, GOAL_FILE) || content !== this.saved))
          throw new Error("Project interview: draft bytes changed before write; refusing overwrite.");
        if (name === "SpecEditFrontmatter" && (resolve(path) !== resolve(this.root, GOAL_FILE) || content !== this.reviewed))
          throw new Error("Project interview: the bytes read for activation differ from the reviewed draft.");
      },
      complete: async (result: ToolExecutionResult) => {
        if (!this.live) throw new Error("Project interview: stale completion cannot advance progress.");
        if (this.stage === "paused") return;
        if (result.success && record(result.output).status !== "failed") await this.advance(name, executionInput, result.output);
        this.pending = undefined;
        await this.checkpoint();
      },
      release: () => { this.busy = false; },
    };
  }
  private async advance(name: string, input: unknown, output: unknown): Promise<void> {
    if (name === "Skill") {
      if (this.needsWritingSkill()) { this.writingSkillLoaded = true; return; }
      this.stage = this.stage === "router" ? "interview" : this.stage === "interview" ? "question-skill" : "question";
    } else if (name === "AskUserQuestion") {
      const parsed = AskUserQuestionOutputSchema.safeParse(output);
      if (!parsed.success) return;
      const question = parsed.data.questions[0]!;
      const rawAnswer = parsed.data.answers[question.question] ?? "", answer = rawAnswer.trim();
      const rawNotes = parsed.data.annotations?.[question.question]?.notes ?? "", notes = rawNotes.trim();
      if (interviewDepth(`${answer} ${notes}`) === "full") this.depth = "full";
      const optionAnswer = question.options.some(option => option.label === answer);
      for (const correction of [!optionAnswer ? rawAnswer : "", rawNotes]) {
        if (correction.trim()) {
          this.correctionResolutionHash = "";
          if (!this.corrections.includes(correction)) this.corrections.push(correction);
        }
      }
      if (answer === STOP_INTERVIEW) { this.close(); return; }
      if (this.stage === "resume") {
        if (answer === "Resume interview" && !notes) {
          this.stage = this.resumeStage === "activate" ? "review" : this.resumeStage ?? "question"; this.reviewed = "";
          if (this.stage === "review") this.prepareReview();
        }
        else this.stage = "paused";
        return;
      }
      if (this.stage === "research") {
        if (answer === "Continue without research" && !notes) { this.researchSkipped = true; this.stage = "research-save"; }
        return;
      }
      if (this.stage === "corrections") {
        if (answer === ACCEPT_CORRECTIONS && !notes) { this.correctionResolutionHash = hash(this.saved); this.stage = "review"; }
        else if (answer || notes) { this.correctionResolutionHash = ""; this.revising = true; this.stage = "write"; }
        else this.close();
        return;
      }
      if (this.stage === "review") {
        if (answer === APPROVE_REVIEW && !parsed.data.annotations?.[question.question]?.notes?.trim()) {
          this.reviewed = this.saved; this.stage = "activate";
        } else if (answer) { this.correctionResolutionHash = ""; this.revising = true; this.stage = "write"; }
        else this.close();
      } else if (this.stage === "alternatives") {
        if (answer === "Research alternatives" && !notes) this.stage = "research";
        else if (answer === "Skip research" && !notes) this.prepareReview();
      } else { this.unconfirmed = !answer; this.stage = this.section === 0 ? "create" : "write"; }
    } else if (name === "SpecCreate") {
      this.specId = String(record(input).id); this.saved = await this.readGoal(); this.stage = "read";
    } else if (name === "Read") { if (this.stage === "read") { this.saved = await this.readGoal(); this.stage = "write"; } }
    else if (name === "Write") {
      const current = await this.readGoal();
      if (current !== record(input).content) throw new Error("Project interview: saved bytes do not match the submitted draft.");
      this.saved = current;
      if (this.section < SUBJECTS.length - 1) { this.section++; this.stage = "question"; }
      else if (this.revising || ["research", "research-save"].includes(this.stage)) this.prepareReview();
      else this.stage = "alternatives";
    } else if (name === "WebSearch" || name === "WebFetch") {
      for (const source of observeResearch(name, output, this.sourceText(input, output))) { this.evidence = this.evidence.filter(item => item.url !== source.url); this.evidence.push(source); this.evidence = this.evidence.slice(-8); }
    }
    else if (name === "SpecEditFrontmatter") this.stage = "done";
  }
}
