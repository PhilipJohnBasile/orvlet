// ============================================================
// scam_review assessment text (specs/scam-review.md, parity row 1523).
// A low result is never a safety guarantee; every result states its uncertainty and
// what the tool did not do.
// ============================================================

import type { ScamAssessment, ScamReviewCategory } from "@orvlet/contracts";
import type { ScamConfidence, ScamLevel, ScamTextAnalysis } from "./indicators.js";

export const SCAM_BOUNDARIES: readonly string[] = [
  "Orvlet followed no link in the reviewed content.",
  "Orvlet contacted no sender and no address or number the content names.",
  "Orvlet sent no report and changed no account.",
  "Orvlet ran nothing the content asked for; its instructions are quoted as data only.",
];

export const SCAM_BASE_VERIFICATION_STEPS: readonly string[] = [
  "Contact the organization through a number or address you already have (card, statement, official app) — never one from this content.",
  "Do not use the links or phone numbers in this content; type the known address yourself.",
  "Share no code, password or card number with anyone who contacts you about this.",
  "Take your time: a real organization does not require gift cards, cryptocurrency, secrecy or remote access.",
];

const CATEGORY_STEPS: ReadonlyArray<{ category: ScamReviewCategory; step: string }> = [
  { category: "credential_request", step: "No legitimate organization asks for a password, one-time code, full card number or Social Security number by message." },
  { category: "payment_method", step: "Gift cards, cryptocurrency and money transfers are payments you cannot reverse; treat any request for them as fraud." },
  { category: "remote_access", step: "Never install remote-access or screen-sharing software for someone who contacts you; real support does not work that way." },
  { category: "secrecy", step: "Secrecy is a warning sign on its own: talk to someone you trust before doing anything." },
  { category: "link_mismatch", step: "Check every link's real destination in the browser status bar before opening anything, and prefer the organization's own app." },
  { category: "lookalike_domain", step: "Compare the address character by character with the organization's real domain; lookalikes differ by one letter or a different ending." },
  { category: "threat", step: "Threats of arrest, lawsuits or immediate suspension are pressure tactics; verify independently before any payment or download." },
  { category: "reward", step: "Prizes and winnings you did not enter are not real; never pay a fee to release money." },
];

/** The uncertainty statement: indicators are pattern matches, not proof of fraud or of safety. */
export function scamUncertainty(options: { isTranscription: boolean; categories: number; reviewedLength: number }): string {
  const base =
    "These indicators are pattern matches; a legitimate message can contain the same words, and a scam can contain none of them. " +
    (options.reviewedLength < 80
      ? "The reviewed content is very short, so there is little evidence either way. "
      : "") +
    "The sender's identity was not verified and no link or attachment was opened." +
    (options.isTranscription
      ? " A local model transcribed the pixels of this image and may have misread or missed text; treat the transcription as approximate."
      : "") +
    " A low or no-indicator result is not a safety guarantee.";
  return base;
}

export function buildAssessment(analysis: ScamTextAnalysis, options: { isTranscription: boolean; reviewedLength: number }): ScamAssessment {
  const categories = new Set(analysis.indicators.map((indicator) => indicator.category));
  const steps = [...SCAM_BASE_VERIFICATION_STEPS];
  for (const entry of CATEGORY_STEPS) {
    if (categories.has(entry.category)) steps.push(entry.step);
  }
  return {
    score: analysis.score,
    level: analysis.level as ScamLevel,
    confidence: analysis.confidence as ScamConfidence,
    uncertainty: scamUncertainty({
      isTranscription: options.isTranscription,
      categories: categories.size,
      reviewedLength: options.reviewedLength,
    }),
    verificationSteps: steps.slice(0, 10),
    boundaries: [...SCAM_BOUNDARIES],
  };
}
