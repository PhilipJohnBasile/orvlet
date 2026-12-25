// ============================================================
// Visual workflow graphs (specs/visual-workflow-editor.md)
// ============================================================
// Local starting points offered by the editor.

import type { VisualWorkflowGraph } from "./graph.js";

export interface VisualWorkflowGraphTemplate {
  id: string;
  title: string;
  description: string;
  /** Run arguments the template's prompts read; the editor proposes them as the workflow's args. */
  args: Readonly<Record<string, { type: "string"; description: string; required: boolean }>>;
  graph: VisualWorkflowGraph;
}

/** Starting points offered by the editor. They are local data; nothing is downloaded. */
export const VISUAL_WORKFLOW_TEMPLATES: readonly VisualWorkflowGraphTemplate[] = [
  {
    id: "implement-test-fix",
    title: "Implement, test and fix",
    description: "A subagent implements a change, the test command checks it, and a second subagent fixes failures.",
    args: { task: { type: "string", description: "What to implement.", required: true } },
    graph: {
      version: 1,
      nodes: [
        {
          id: "implement",
          kind: "agent",
          title: "Implement the change",
          position: { x: 0, y: 0 },
          actor: "implementer",
          role: "You implement changes in this workspace and describe exactly what you changed.",
          prompt: "Implement: {{args.task}}. Report ok true when you finished and summarize the change.",
        },
        {
          id: "test",
          kind: "command",
          title: "Run the tests",
          position: { x: 0, y: 140 },
          command: "npm",
          args: ["test"],
        },
        { id: "passed", kind: "branch", title: "Did the tests pass?", position: { x: 0, y: 280 }, source: "test" },
        {
          id: "summarize",
          kind: "agent",
          title: "Summarize the result",
          position: { x: -220, y: 420 },
          actor: "summarizer",
          role: "You write short, factual change summaries.",
          prompt: "Summarize this change for a reviewer: {{steps.implement}}",
          tools: [],
        },
        {
          id: "fix",
          kind: "agent",
          title: "Fix the failing tests",
          position: { x: 220, y: 420 },
          actor: "fixer",
          role: "You fix failing tests without weakening them.",
          prompt: "The tests failed after this change: {{steps.implement}}\nTest output: {{steps.test}}\nFix the cause.",
        },
      ],
      edges: [
        { id: "e1", from: "implement", to: "test" },
        { id: "e2", from: "test", to: "passed" },
        { id: "e3", from: "passed", to: "summarize", when: "yes" },
        { id: "e4", from: "passed", to: "fix", when: "no" },
      ],
    },
  },
  {
    id: "review-and-triage",
    title: "Review and triage",
    description: "A reviewer reads the change; findings go to a fixer, a clean review goes to a report.",
    args: {},
    graph: {
      version: 1,
      nodes: [
        {
          id: "review",
          kind: "agent",
          title: "Review the change",
          position: { x: 0, y: 0 },
          actor: "reviewer",
          role: "You review code for correctness. Report ok true only when you found no problems.",
          prompt: "Review the uncommitted changes in this workspace.",
          tools: ["Read", "Grep", "Glob"],
        },
        { id: "clean", kind: "branch", title: "Is the change clean?", position: { x: 0, y: 140 }, source: "review" },
        {
          id: "report",
          kind: "agent",
          title: "Write the review report",
          position: { x: -220, y: 280 },
          actor: "reporter",
          role: "You write short review reports.",
          prompt: "Write a short approval note based on: {{steps.review}}",
          tools: [],
        },
        {
          id: "address",
          kind: "agent",
          title: "Address the findings",
          position: { x: 220, y: 280 },
          actor: "fixer",
          role: "You fix review findings one by one.",
          prompt: "Address these review findings: {{steps.review}}",
        },
      ],
      edges: [
        { id: "e1", from: "review", to: "clean" },
        { id: "e2", from: "clean", to: "report", when: "yes" },
        { id: "e3", from: "clean", to: "address", when: "no" },
      ],
    },
  },
  {
    id: "guarded-change",
    title: "Guarded change",
    description:
      "A custom guardrail screens the request before a subagent implements it, and a second guardrail screens the change summary before it is reported.",
    args: { task: { type: "string", description: "What to implement.", required: true } },
    graph: {
      version: 1,
      nodes: [
        {
          id: "check-request",
          kind: "guardrail",
          title: "Check the request",
          position: { x: 0, y: 0 },
          input: "{{args.task}}",
          blockedTerms: ["rm -rf", "force push", "--no-verify", "production"],
          requiredTerms: [],
          maxCharacters: 2000,
        },
        {
          id: "implement",
          kind: "agent",
          title: "Implement the change",
          position: { x: -220, y: 140 },
          actor: "implementer",
          role: "You implement changes in this workspace and describe exactly what you changed.",
          prompt: "Implement: {{args.task}}. Report ok true when you finished and summarize the change.",
        },
        {
          id: "refuse",
          kind: "agent",
          title: "Explain the refusal",
          position: { x: 220, y: 140 },
          actor: "explainer",
          role: "You explain briefly why a request was not carried out. You never do the requested work.",
          prompt: "This request was stopped by a guardrail: {{args.task}}\nGuardrail result: {{steps.check-request}}\nExplain why, and what an acceptable request would look like.",
          tools: [],
        },
        {
          id: "check-summary",
          kind: "guardrail",
          title: "Check the change summary",
          position: { x: -220, y: 280 },
          input: "{{steps.implement}}",
          blockedTerms: ["BEGIN PRIVATE KEY", "password="],
          requiredTerms: [],
        },
        {
          id: "summarize",
          kind: "agent",
          title: "Summarize the result",
          position: { x: -220, y: 420 },
          actor: "summarizer",
          role: "You write short, factual change summaries.",
          prompt: "Summarize this change for a reviewer: {{steps.implement}}",
          tools: [],
        },
      ],
      edges: [
        { id: "e1", from: "check-request", to: "implement", when: "yes" },
        { id: "e2", from: "check-request", to: "refuse", when: "no" },
        { id: "e3", from: "implement", to: "check-summary" },
        { id: "e4", from: "check-summary", to: "summarize", when: "yes" },
      ],
    },
  },
];
