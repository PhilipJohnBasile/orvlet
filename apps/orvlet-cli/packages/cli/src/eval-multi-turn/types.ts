// Multi-turn simulated-user coding eval (specs/multi-turn-eval.md): contracts.
export type TurnIntent = "request" | "followup" | "correction" | "scope-change";
export type Files = Record<string, string>;

export interface TextCheck {
  file: string;
  text: string;
}

export interface TurnSpec {
  intent: TurnIntent;
  message: string;
  /** Test files the harness writes after the agent acts, then runs with everything before. */
  acceptance: Files;
  present: TextCheck[];
  absent: TextCheck[];
}

export interface MultiTurnTask {
  id: string;
  title: string;
  files: Files;
  turns: TurnSpec[];
  /** Known-good file writes per turn, used by the shipped reference agent. */
  reference: Files[];
}

export interface TestRun {
  code: number | null;
  passed: string[];
  failed: string[];
}

export interface TaskWorkspace {
  read(path: string): Promise<string | undefined>;
  write(files: Files): Promise<void>;
  runTests(): Promise<TestRun>;
}

export interface CodingAgent {
  act(message: string, workspace: Pick<TaskWorkspace, "read" | "write"> & { readonly root?: string }): Promise<string>;
}

export interface UserTurnContext {
  turnIndex: number;
  intent: TurnIntent;
  history: ReadonlyArray<{ user: string; agent: string }>;
}

export interface SimulatedUser {
  /** Returns the message to send; `fallback` is true when a model user fell back to the script. */
  next(scripted: string, context: UserTurnContext): Promise<{ message: string; fallback: boolean }>;
}

export interface TurnResult {
  turn: number;
  intent: TurnIntent;
  userMessage: string;
  userFallback: boolean;
  tests: { passed: boolean; code: number | null; failed: string[] };
  requested: { passed: boolean; missing: string[]; unwanted: string[] };
  regressions: string[];
  passed: boolean;
}

export interface TaskResult {
  id: string;
  title: string;
  turns: TurnResult[];
  completed: boolean;
}
