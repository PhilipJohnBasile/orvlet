// Skill and workflow scenario harness (specs/skill-scenario-eval.md): the simulated user's
// counterpart. The persona answers AskUserQuestion from the scenario's script and denies every
// other ask, so a scenario can never widen a headless run's permissions.
import type {
  PermissionBrokerPort,
  PermissionBrokerRequest,
  PermissionBrokerRequestOptions,
  PermissionBrokerResult,
} from "@orvlet/contracts";
import { PERSONA_QUESTION_TOOL } from "./event-log.js";
import type { SkillScenario } from "./scenario.js";

/** What the model sees when it asks something the script has no answer for. */
export const PERSONA_UNMATCHED_REASON =
  "The scenario persona has no scripted answer for this question.";

const QUESTIONS_ONLY_REASON = (toolName: string): string =>
  `The scenario persona answers clarification questions only; ${toolName} needs an approval nobody grants here.`;

const askQuestionsSchema = {
  parse: (input: unknown): Array<{ question: string; header?: string }> => {
    const record =
      typeof input === "object" && input !== null && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {};
    const questions = Array.isArray(record.questions) ? record.questions : [];
    return questions.flatMap((question) => {
      if (typeof question !== "object" || question === null) return [];
      const value = question as Record<string, unknown>;
      if (typeof value.question !== "string" || value.question.length === 0) return [];
      return [
        {
          question: value.question,
          ...(typeof value.header === "string" && value.header.length > 0
            ? { header: value.header }
            : {}),
        },
      ];
    });
  },
};

export interface PersonaQuestionAnswer {
  question: string;
  header?: string;
  answer: string;
}

export interface PersonaBroker extends PermissionBrokerPort {
  /** Every question the persona answered, in order (evidence for the report). */
  readonly answered: PersonaQuestionAnswer[];
  /** Every ask the persona refused: a non-question approval or an unmatched question. */
  readonly refused: Array<{ toolName: string; reason: string }>;
}

/**
 * Finds the first rule whose `match` is a case-insensitive substring of the question's header or
 * its text. Matching is on the question the model asked, never on the answer's position.
 */
export function findPersonaRule(
  rules: readonly { match: string; answer: string }[],
  question: { question: string; header?: string },
): { match: string; answer: string } | undefined {
  const needle = (value: string): string => value.trim().toLocaleLowerCase("en-US");
  const candidates = [question.header ?? "", question.question];
  for (const rule of rules) {
    const match = needle(rule.match);
    if (candidates.some((candidate) => candidate.length > 0 && needle(candidate).includes(match))) {
      return rule;
    }
  }
  return undefined;
}

/** The permission broker one scenario run uses. `unattended`: approvals are never granted. */
export function createPersonaBroker(scenario: SkillScenario): PersonaBroker {
  const answered: PersonaQuestionAnswer[] = [];
  const refused: Array<{ toolName: string; reason: string }> = [];
  const rules = scenario.persona.answers;
  return {
    unattended: true,
    answered,
    refused,
    async requestPermission(
      request: PermissionBrokerRequest,
      _options?: PermissionBrokerRequestOptions,
    ): Promise<PermissionBrokerResult> {
      const resolvedAt = new Date();
      if (request.toolName !== PERSONA_QUESTION_TOOL) {
        const reason = QUESTIONS_ONLY_REASON(request.toolName);
        refused.push({ toolName: request.toolName, reason });
        return { decision: "deny", reason, resolvedAt };
      }
      const questions = askQuestionsSchema.parse(request.input);
      const answers: Record<string, string> = {};
      let matched = 0;
      for (const question of questions) {
        const rule = findPersonaRule(rules, question);
        if (!rule) continue;
        answers[question.question] = rule.answer;
        matched += 1;
        answered.push({
          question: question.question,
          ...(question.header === undefined ? {} : { header: question.header }),
          answer: rule.answer,
        });
      }
      if (matched === 0) {
        refused.push({ toolName: request.toolName, reason: PERSONA_UNMATCHED_REASON });
        return { decision: "deny", reason: PERSONA_UNMATCHED_REASON, resolvedAt };
      }
      const input =
        typeof request.input === "object" && request.input !== null && !Array.isArray(request.input)
          ? (request.input as Record<string, unknown>)
          : {};
      return {
        decision: "modify",
        modifiedInput: { ...input, answers },
        reason: "Answered by the scenario persona script.",
        resolvedAt,
      };
    },
  };
}
