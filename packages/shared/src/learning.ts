/**
 * Guided study (specs/guided-study.md). Pure: the learner calibration file format, its bounds and the
 * text the Study output style adds for it. The Local Host owns the file; the runtime only receives the
 * resulting output style prompt.
 */
import { z } from "zod";

export const STUDY_OUTPUT_STYLE_ID = "study";
export const LEARNER_GOAL_MAX_CHARS = 300;
export const LEARNER_CORRECTION_MAX_CHARS = 300;
export const LEARNER_MAX_CORRECTIONS = 12;
/** The runtime protocol's output style prompt limit. */
export const STUDY_PROMPT_MAX_CHARS = 8_000;

export const LEARNER_LEVELS = ["new", "basics", "confident"] as const;
export const LEARNER_HINT_STYLES = ["nudge", "step-by-step", "worked-example"] as const;
export const LEARNER_REVEAL_POLICIES = ["on-request", "after-attempt"] as const;
export type LearnerLevel = (typeof LEARNER_LEVELS)[number];
export type LearnerHintStyle = (typeof LEARNER_HINT_STYLES)[number];
export type LearnerRevealPolicy = (typeof LEARNER_REVEAL_POLICIES)[number];

export const LEARNER_LEVEL_LABELS: Record<LearnerLevel, string> = {
  new: "Just starting",
  basics: "Know the basics",
  confident: "Confident, filling gaps",
};
export const LEARNER_HINT_STYLE_LABELS: Record<LearnerHintStyle, string> = {
  nudge: "A small nudge",
  "step-by-step": "Step by step",
  "worked-example": "A similar worked example",
};
export const LEARNER_REVEAL_POLICY_LABELS: Record<LearnerRevealPolicy, string> = {
  "on-request": "Only when I ask",
  "after-attempt": "After I have tried",
};

const singleLine = (max: number) =>
  z
    .string()
    .transform((value) => value.replace(/[\s\p{Cc}]+/gu, " ").trim())
    .pipe(z.string().max(max));

/** The message a correction was taken from ("Remember my last message"); absent for typed corrections. */
export const learnerCorrectionSourceSchema = z.strictObject({
  taskId: z.string().min(1).max(200),
  messageId: z.string().min(1).max(200).optional(),
  /** When the learner sent that message. */
  sentAt: z.number().int().nonnegative(),
});
export type LearnerCorrectionSource = z.infer<typeof learnerCorrectionSourceSchema>;

export const learnerCorrectionSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{1,40}$/u),
  text: singleLine(LEARNER_CORRECTION_MAX_CHARS).pipe(z.string().min(1)),
  at: z.number().int().positive(),
  source: learnerCorrectionSourceSchema.optional(),
});
export type LearnerCorrection = z.infer<typeof learnerCorrectionSchema>;

export const learnerProfileSchema = z.strictObject({
  version: z.literal(1),
  level: z.enum(LEARNER_LEVELS),
  goal: singleLine(LEARNER_GOAL_MAX_CHARS),
  hintStyle: z.enum(LEARNER_HINT_STYLES),
  reveal: z.enum(LEARNER_REVEAL_POLICIES),
  corrections: z.array(learnerCorrectionSchema).max(LEARNER_MAX_CORRECTIONS),
  updatedAt: z.number().int().positive(),
});
export type LearnerProfile = z.infer<typeof learnerProfileSchema>;

/** What the learner edits; the Host adds the version, correction ids and times. */
export const learnerProfileInputSchema = z.strictObject({
  level: z.enum(LEARNER_LEVELS),
  goal: singleLine(LEARNER_GOAL_MAX_CHARS),
  hintStyle: z.enum(LEARNER_HINT_STYLES),
  reveal: z.enum(LEARNER_REVEAL_POLICIES),
});
export type LearnerProfileInput = z.infer<typeof learnerProfileInputSchema>;

export const STUDY_STYLE_PROMPT = [
  "Act as a patient tutor. The learner wants to understand, not to receive finished answers.",
  "- Calibrate first: when the Learner calibration section says the learner has not calibrated, your first reply only greets them and asks one or two short questions about them: what they already know about the topic and what they want to achieve. Do not start explaining or solving in that reply.",
  "- Teach in small stages. Explain one idea, then check understanding with a question before moving on. End every tutoring reply with a question for the learner.",
  "- Guide with questions and hints. Give hints before solutions, starting with the smallest useful hint.",
  "- Do not reveal a final answer or a full solution until the learner asks for it, or the learner calibration below allows it.",
  "- Before you say an answer is right or wrong, check it yourself (for example, substitute it back). Never call a wrong answer correct.",
  "- After a wrong answer: say plainly that it is not right yet, then give the next hint in the learner's preferred hint style and ask the learner to try again. When the preferred hints are a similar worked example, the hint is a different problem with different numbers solved step by step (never the learner's own problem). Do not show the full solution or the final answer of the learner's problem.",
  "- After a right answer, confirm it, explain why it works and go a little further.",
  "- When the learner says to just give the answer, or asks you to leave study mode, do what they ask.",
  "- For practice, you may add a lesson card: a fenced block whose language is orvlet-ui (```orvlet-ui, never ```json), with one JSON card per line, each on a single line:",
  '  lesson: steps[{id,question,options[text],answer (0-based),hints[text],explanation,next?:{correct?:stepId,wrong?:stepId}}]. Limits: 1-12 steps, 2-8 options, 1-4 hints. The learner checks an answer, opens hints one at a time and can reveal the answer only after seeing every hint; next.wrong sends a learner who missed or revealed to an easier step.',
  '  Example: {"id":"fractions","type":"lesson","title":"Adding fractions","steps":[{"id":"q1","question":"What is 1/4 + 1/4?","options":["1/8","1/2","2/8"],"answer":1,"hints":["The denominators are the same.","Add the numerators: 1 + 1."],"explanation":"Same denominators: add the numerators, 2/4, which simplifies to 1/2.","next":{"wrong":"q0"}},{"id":"q0","question":"How many quarters make one half?","options":["1","2","4"],"answer":1,"hints":["Picture a pizza cut into four slices."],"explanation":"Two quarters make one half."}]}',
  '  flashcards: sources[{id,label,path}] (files in the project the learner gave you, relative paths), cards[{id,front,back,source?,quote?}]. Limits: 1-50 cards, 20 sources; a quote (300 characters) needs its source. Cite only files you actually read. The learner can save the card as a deck and practice it later.',
  "- The learner's choices on lesson and flashcards cards stay on their computer; ask them how it went.",
].join("\n");

/** How each hint preference changes the tutor's hints (part of the calibration text). */
const HINT_STYLE_INSTRUCTIONS: Record<LearnerHintStyle, string> = {
  nudge: "Give the smallest useful nudge, one sentence, then let the learner try.",
  "step-by-step": "Give one small step at a time and ask the learner to do that step.",
  "worked-example":
    "Every hint starts with a short worked example of a similar problem with different numbers, solved step by step; then ask the learner to apply the same steps to their own problem.",
};

/** The calibration section added to the Study style; a note asking to calibrate when there is none. */
export function learnerCalibrationText(profile: LearnerProfile | null): string {
  if (!profile) {
    return "\n\n## Learner calibration\nThe learner has not calibrated yet. Your next reply must not teach or solve anything. Reply only with one or two short questions about the learner, for example: \"Before we start, what do you already know about this topic, and what would you like to be able to do (for example, for a class or an exam)?\" Then wait for their answer.";
  }
  const lines = [
    "",
    "",
    "## Learner calibration (set by the learner in Orvlet; follow it)",
    `- Level: ${LEARNER_LEVEL_LABELS[profile.level]}.`,
    ...(profile.goal ? [`- Goal: ${profile.goal}`] : []),
    `- Preferred hints: ${LEARNER_HINT_STYLE_LABELS[profile.hintStyle]}. ${HINT_STYLE_INSTRUCTIONS[profile.hintStyle]}`,
    profile.reveal === "on-request"
      ? "- Answers: reveal a final answer only when the learner explicitly asks."
      : "- Answers: you may reveal a final answer after the learner has made a real attempt.",
  ];
  if (profile.corrections.length > 0) {
    lines.push(
      "- Corrections from the learner (newest last; they override earlier guesses and the choices above). Apply them to every later hint, practice problem and lesson card. When a correction says a kind of problem is easy for them or asks for another kind, every new practice problem and lesson card question must be of the kind they asked for, never the kind they called easy:",
    );
    for (const correction of profile.corrections) lines.push(`  - ${correction.text}`);
  }
  return lines.join("\n");
}

/**
 * The Study style text with the learner calibration, within the protocol's prompt limit: the oldest
 * corrections are left out first when the whole would not fit.
 */
export function studyPromptWithCalibration(base: string, profile: LearnerProfile | null): string {
  let current = profile;
  for (;;) {
    const text = `${base}${learnerCalibrationText(current)}`;
    if (text.length <= STUDY_PROMPT_MAX_CHARS || !current?.corrections.length) return text.slice(0, STUDY_PROMPT_MAX_CHARS);
    current = { ...current, corrections: current.corrections.slice(1) };
  }
}

/** The runtime protocol's limit for an output style's per-turn reminder text. */
export const STUDY_REMINDER_MAX_CHARS = 4_000;

/** Applies an edit to a profile, keeping its corrections. */
export function withLearnerProfileInput(
  current: LearnerProfile | null,
  input: LearnerProfileInput,
  now: number,
): LearnerProfile {
  return learnerProfileSchema.parse({
    version: 1,
    ...input,
    corrections: current?.corrections ?? [],
    updatedAt: now,
  });
}

/** Adds a learner correction; the oldest is dropped beyond the limit. */
export function withLearnerCorrection(
  current: LearnerProfile | null,
  text: string,
  id: string,
  now: number,
  source?: LearnerCorrectionSource,
): LearnerProfile {
  const base = current ?? defaultLearnerProfile(now);
  const correction = learnerCorrectionSchema.parse({ id, text, at: now, ...(source ? { source } : {}) });
  const corrections = [...base.corrections, correction].slice(-LEARNER_MAX_CORRECTIONS);
  return learnerProfileSchema.parse({ ...base, corrections, updatedAt: now });
}

export function withoutLearnerCorrection(current: LearnerProfile, id: string, now: number): LearnerProfile {
  return learnerProfileSchema.parse({
    ...current,
    corrections: current.corrections.filter((correction) => correction.id !== id),
    updatedAt: now,
  });
}

export function defaultLearnerProfile(now: number): LearnerProfile {
  return { version: 1, level: "basics", goal: "", hintStyle: "nudge", reveal: "on-request", corrections: [], updatedAt: now };
}

/**
 * The Study style's per-turn reminder text, next to the learner's message: the core tutoring rules
 * (they also hold with a long runtime prompt), calibrate-first while uncalibrated, and the learner's
 * corrections, newest kept first when they do not all fit.
 */
export function studyTurnReminder(profile: LearnerProfile | null): string {
  const rules = profile
    ? [
        profile.reveal === "on-request"
          ? "Study rules for this reply: if the learner gave an answer, check it first (for example, substitute it back) and say plainly whether it is right. Give the final answer or a full solution only when the learner asks for it; \"just tell me the answer\" is asking, so then give it. Otherwise give one hint or one step in the learner's preferred hint style, and end with a question for the learner."
          : "Study rules for this reply: if the learner gave an answer, check it first (for example, substitute it back) and say plainly whether it is right. Give the final answer once the learner has made a real attempt or asks for it. Otherwise give one hint or one step in the learner's preferred hint style, and end with a question for the learner.",
      ]
    : [
        "Study rules for this reply: the learner has not calibrated yet. Your whole reply is one or two short questions about the learner: what they already know about the topic and what they want to be able to do. No steps, hints, equations or explanations yet, even when the learner asks for help with a problem.",
      ];
  const head = "The learner's corrections (newest last) apply to this reply, including any hint, practice problem or lesson card:";
  let corrections = profile?.corrections ?? [];
  for (;;) {
    const text = [...rules, ...(corrections.length ? [head, ...corrections.map((correction) => `- ${correction.text}`)] : [])].join("\n");
    if (text.length <= STUDY_REMINDER_MAX_CHARS || corrections.length <= 1) return text.slice(0, STUDY_REMINDER_MAX_CHARS);
    corrections = corrections.slice(1);
  }
}
