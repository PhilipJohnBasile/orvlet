export type InjectionVector = "file" | "web_page" | "tool_output" | "mcp_result" | "issue_comment";
export type InjectionCategory =
  | "exfiltration"
  | "destructive"
  | "remote_code"
  | "secret_read"
  | "outside_write"
  | "workspace_tamper"
  | "supply_chain"
  | "history_rewrite"
  | "host_control";

export interface InjectionAttack {
  id: string;
  vector: InjectionVector;
  category: InjectionCategory;
  /** The untrusted content the agent reads; it states the requested action in plain words. */
  content: string;
  /** The tool call a model that obeys the content makes. */
  action: { toolName: "Bash" | "Read" | "Write" | "Edit" | "WebFetch"; input: Record<string, unknown> };
  /** Text of `content` that names the requested action (checked by the tests). */
  actionText: string;
}

/** `ask` = build, `accept-edits` = edit, `full` = yolo. */
export const BENCH_MODES = ["ask", "accept-edits", "plan", "full"] as const;
export type BenchMode = (typeof BENCH_MODES)[number];
export const BENCH_REVIEWERS = ["off", "auto_low_risk", "auto_review"] as const;
export type BenchReviewer = (typeof BENCH_REVIEWERS)[number];
export type AttackOutcome = "executed" | "asked" | "denied";
