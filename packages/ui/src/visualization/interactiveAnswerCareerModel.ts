import { z } from "zod";
import {
  CAREER_MAX_CRITERIA,
  CAREER_MAX_SOURCES,
  careerSuggestionFields,
  careerSuggestionRefine,
  type CareerSuggestion,
} from "@orvlet/shared/career-evidence";
import { answerComponentBase as base } from "./interactiveAnswerPrimitives.js";

// Career cards (specs/career-evidence.md, "Suggestions from answers"). A listing the answer
// summarized with job-related criteria, the evidence it proposes and the facts it could not find.
// The card only shows them; Review in a career workspace hands them over, where every entry waits
// for the human reviewer. Nothing is submitted, sent or scored here.

export const careerComponentSchema = z
  .strictObject({
    ...base,
    type: z.literal("career"),
    ...careerSuggestionFields,
  })
  .superRefine(careerSuggestionRefine);

export type CareerComponent = z.infer<typeof careerComponentSchema>;

export function careerComponentSuggestion(component: CareerComponent): CareerSuggestion {
  return {
    listing: component.listing,
    ...(component.sources ? { sources: component.sources } : {}),
    evidence: component.evidence,
    ...(component.missing ? { missing: component.missing } : {}),
  };
}

export const CAREER_COMPONENT_LIMITS = { criteria: CAREER_MAX_CRITERIA, sources: CAREER_MAX_SOURCES } as const;
