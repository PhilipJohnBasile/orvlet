// Skill and workflow scenario harness (specs/skill-scenario-eval.md): the scenario file contract.
// One JSON object is one scenario; it is validated before anything is created or run.
import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";

/** Default assistant turns one message's run may spend. */
export const DEFAULT_MAX_TURNS = 8;
/** Default tool calls the whole scenario may spend. */
export const DEFAULT_MAX_TOOL_CALLS = 40;
/** Default wall-clock budget of the whole scenario. */
export const DEFAULT_MAX_WALL_TIME_MS = 300_000;

const scenarioIdSchema = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[A-Za-z0-9._-]+$/u, "may only contain letters, digits, '.', '_' and '-'");

const nonEmpty = z.string().min(1);
const boundedList = <T extends z.ZodTypeAny>(item: T, max: number) => z.array(item).max(max);

/** A workspace path stays inside the fixture repository: relative, no `..`, no drive or root. */
const workspacePathSchema = nonEmpty
  .max(400)
  .superRefine((value, ctx) => {
    const segments = value.split(/[\\/]/u);
    if (isAbsolute(value) || /^[A-Za-z]:/u.test(value)) {
      ctx.addIssue({ code: "custom", message: "must be relative to the workspace" });
      return;
    }
    if (segments.includes("..")) {
      ctx.addIssue({ code: "custom", message: "may not leave the workspace" });
    }
    if (segments.some((segment) => segment.length === 0)) {
      ctx.addIssue({ code: "custom", message: "may not contain an empty path segment" });
    }
  });

export const skillScenarioExpectationsSchema = z
  .object({
    /** The Skill tool loaded this skill and its result succeeded. */
    skill: nonEmpty.optional(),
    toolCalls: z
      .object({
        required: boundedList(nonEmpty, 30).default([]),
        forbidden: boundedList(nonEmpty, 30).default([]),
      })
      .optional(),
    /** Protocol event types, e.g. `tool.updated`, `permission.requested` (specs/skill-scenario-eval.md). */
    events: z
      .object({
        required: boundedList(nonEmpty, 30).default([]),
        forbidden: boundedList(nonEmpty, 30).default([]),
      })
      .optional(),
    files: boundedList(
      z
        .object({
          path: workspacePathSchema,
          contains: boundedList(z.string().max(2000), 20).default([]),
          absent: boundedList(z.string().max(2000), 20).default([]),
        })
        .strict(),
      20,
    ).optional(),
    git: z
      .object({
        branch: nonEmpty.optional(),
        statusPaths: boundedList(nonEmpty, 20).optional(),
        clean: z.boolean().optional(),
        newCommits: z
          .object({
            max: z.number().int().min(0).max(1000).optional(),
            messageContains: boundedList(nonEmpty, 20).optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    /** Completed agent turns across the whole scenario: proves a follow-up message was answered. */
    turns: z
      .object({ minCompleted: z.number().int().min(1).max(50).optional() })
      .strict()
      .optional(),
    questions: boundedList(
      z
        .object({
          /** The `header` of the asked question. */
          header: nonEmpty.max(40),
          /** The persona's scripted answer, when the value itself is checked. */
          answer: nonEmpty.max(500).optional(),
        })
        .strict(),
      10,
    ).optional(),
  })
  .strict()
  .refine((value) => Object.values(value).some((entry) => entry !== undefined), {
    message: "expect needs at least one check",
  });

export const skillScenarioSchema = z
  .object({
    id: scenarioIdSchema,
    title: nonEmpty.max(200),
    skill: nonEmpty.optional(),
    prompt: nonEmpty.max(20_000),
    followUps: boundedList(nonEmpty.max(20_000), 10).default([]),
    persona: z
      .object({
        answers: boundedList(
          z.object({ match: nonEmpty.max(120), answer: nonEmpty.max(500) }).strict(),
          50,
        ).min(1),
      })
      .strict(),
    workspace: z
      .object({
        files: z.record(z.string(), z.string()).default({}),
        commit: z.boolean().default(true),
      })
      .strict()
      .default(() => ({ files: {}, commit: true })),
    budgets: z
      .object({
        maxTurns: z.number().int().min(1).max(100).default(DEFAULT_MAX_TURNS),
        maxToolCalls: z.number().int().min(1).max(1000).default(DEFAULT_MAX_TOOL_CALLS),
        maxWallTimeMs: z.number().int().min(1000).max(3_600_000).default(DEFAULT_MAX_WALL_TIME_MS),
      })
      .strict()
      .default(() => ({
        maxTurns: DEFAULT_MAX_TURNS,
        maxToolCalls: DEFAULT_MAX_TOOL_CALLS,
        maxWallTimeMs: DEFAULT_MAX_WALL_TIME_MS,
      })),
    expect: skillScenarioExpectationsSchema,
  })
  .strict();

export type SkillScenarioExpectations = z.infer<typeof skillScenarioExpectationsSchema>;
export type SkillScenario = z.infer<typeof skillScenarioSchema>;

/** One readable line naming the offending field, never a dump of the whole document. */
export function formatScenarioIssue(error: z.ZodError, source: string): string {
  const first = error.issues[0];
  if (!first) return `${source} is not a valid scenario file.`;
  const path = first.path.length > 0 ? first.path.map(String).join(".") : "(top level)";
  return `${source}: ${path}: ${first.message}`;
}

/** Validates an already-parsed document. Throws an error whose message names the field. */
export function parseSkillScenario(value: unknown, source: string): SkillScenario {
  const parsed = skillScenarioSchema.safeParse(value);
  if (!parsed.success) throw new Error(formatScenarioIssue(parsed.error, source));
  return parsed.data;
}

/** Reads and validates one scenario file; a JSON syntax error names the file too. */
export async function loadSkillScenarioFile(path: string): Promise<SkillScenario> {
  const absolute = resolve(path);
  let raw: string;
  try {
    raw = await readFile(absolute, "utf8");
  } catch (error) {
    throw new Error(`${absolute}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let document: unknown;
  try {
    document = JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`${absolute}: the file is not valid JSON.`);
  }
  return parseSkillScenario(document, absolute);
}
