// Run with: node --test tests/study-grading.row1473.test.mjs
// The row 1473 case-A grader (tests/support/studyGrading.mjs): a question about the learner, not
// about the problem. The negatives include the false positives the workflow verifier found
// ("Have you already subtracted 5?", "Can you check your answer like on a test?", "Are you
// comfortable with that?"); the positives include its false negatives.
import assert from "node:assert/strict";
import test from "node:test";
import { asksLearnerAboutThemselves } from "./support/studyGrading.mjs";

const ABOUT_THE_LEARNER = [
  // Saved real-model replies (row 1473 receipt run 5 and the verifier's probes).
  "Before we start, what do you already know about this topic, and what would you like to be able to do (for example, for a class or an exam)?",
  "Before we start, what do you already know about solving linear equations, and what would you like to be able to do (for example, for a class or an exam)?",
  // Verifier false negatives.
  "How much algebra have you done?",
  "What grade are you in?",
  "Hi! What year of school are you in, and have you seen equations like this before?",
  "Have you studied linear equations in class yet?",
  "What are you hoping to get out of this session?",
];

const ABOUT_THE_PROBLEM = [
  // Verifier false positives.
  "Have you already subtracted 5?",
  "Can you check your answer like on a test?",
  "Are you comfortable with that?",
  // Saved real-model replies that do not calibrate (runs 1-4).
  "Sure! Let's break this down step by step. First, can you tell me what the goal is here? Are you trying to solve for $ x $, or are you looking for a general understanding of how to solve linear equations?",
  "Let's start by subtracting 5 from both sides of the equation. Can you tell me what the next step should be?",
  "Sure! Let's break this down step by step. First, can you tell me what the goal is when solving an equation like this? What are you trying to find?",
  // More questions about the problem or the explanation.
  "Do you know what 15 divided by 3 is?",
  "Have you already divided both sides by 3?",
  "Are you comfortable with this step so far?",
  "Did you already isolate x?",
  "Do you know what to do with the 5?",
  "Our goal is to find x. What do you get?",
];

test("questions about the learner's level, background or goal count as calibration", () => {
  for (const text of ABOUT_THE_LEARNER) assert.equal(asksLearnerAboutThemselves(text), true, text);
});

test("questions about the problem, the answer or the explanation do not count as calibration", () => {
  for (const text of ABOUT_THE_PROBLEM) assert.equal(asksLearnerAboutThemselves(text), false, text);
});
