// Pure-CPU Interactive Agent Trajectory Time-Travel & Fork-Diff Replay (ledger row #3408).
// Immutable tree/DAG checkpoint store supporting historical turn forks, scrubbing, and fork-diffing.

export type TrajectoryToolPolicy = "default" | "read_only" | "strict_approval" | "offline_only";
export type TrajectoryOutcome = "pass" | "fail" | "in_progress";

export interface TrajectoryOverrideSpec {
  readonly modelId?: string;
  readonly quantization?: string;
  readonly temperature?: number;
  readonly systemPromptDelta?: string;
  readonly toolPolicy?: TrajectoryToolPolicy;
}

export interface TrajectoryToolCall {
  readonly id: string;
  readonly name: string;
  readonly argsHash: string;
  readonly status: "ok" | "error" | "denied";
  readonly durationMs: number;
  readonly outputSummary?: string;
}

export interface TrajectoryFilePatch {
  readonly filePath: string;
  readonly status: "added" | "modified" | "deleted" | "renamed";
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly contentHash: string;
}

export interface TrajectoryTurnCheckpoint {
  readonly turnId: string;
  readonly parentTurnId: string | null;
  readonly branchId: string;
  readonly depth: number;
  readonly createdAtMs: number;
  readonly gitTreeSha?: string;
  readonly promptSummary: string;
  readonly assistantSummary: string;
  readonly toolCalls: readonly TrajectoryToolCall[];
  readonly filePatches: readonly TrajectoryFilePatch[];
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly latencyMs: number;
  readonly outcome: TrajectoryOutcome;
}

export interface TrajectoryBranch {
  readonly branchId: string;
  readonly label: string;
  readonly parentBranchId: string | null;
  readonly forkFromTurnId: string | null;
  readonly headTurnId: string | null;
  readonly overrideSpec: TrajectoryOverrideSpec;
  readonly createdAtMs: number;
}

export interface TrajectoryStoreState {
  readonly rootBranchId: string;
  readonly branches: Readonly<Record<string, TrajectoryBranch>>;
  readonly checkpoints: Readonly<Record<string, TrajectoryTurnCheckpoint>>;
}

export interface AppendCheckpointInput {
  readonly branchId: string;
  readonly turnId: string;
  readonly createdAtMs: number;
  readonly gitTreeSha?: string;
  readonly promptSummary: string;
  readonly assistantSummary: string;
  readonly toolCalls?: readonly TrajectoryToolCall[];
  readonly filePatches?: readonly TrajectoryFilePatch[];
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly latencyMs: number;
  readonly outcome: TrajectoryOutcome;
}

export interface ForkTrajectoryInput {
  readonly sourceTurnId: string;
  readonly newBranchId: string;
  readonly label: string;
  readonly overrideSpec: TrajectoryOverrideSpec;
  readonly createdAtMs: number;
}

export interface TrajectoryScrubSnapshot {
  readonly branchId: string;
  readonly stepIndex: number;
  readonly totalSteps: number;
  readonly checkpoint: TrajectoryTurnCheckpoint;
  readonly cumulativeFilePatches: Readonly<Record<string, TrajectoryFilePatch>>;
  readonly canStepBack: boolean;
  readonly canStepForward: boolean;
}

export interface ToolCallSequenceDiffEntry {
  readonly index: number;
  readonly kind: "matched" | "changed" | "left_only" | "right_only";
  readonly left?: TrajectoryToolCall;
  readonly right?: TrajectoryToolCall;
}

export interface FilePatchDiffSummary {
  readonly onlyLeft: readonly TrajectoryFilePatch[];
  readonly onlyRight: readonly TrajectoryFilePatch[];
  readonly bothIdentical: readonly string[];
  readonly bothDifferent: readonly { readonly filePath: string; readonly left: TrajectoryFilePatch; readonly right: TrajectoryFilePatch }[];
  readonly leftLinesAdded: number;
  readonly leftLinesRemoved: number;
  readonly rightLinesAdded: number;
  readonly rightLinesRemoved: number;
}

export interface BranchMetricsDelta {
  readonly leftPromptTokens: number;
  readonly rightPromptTokens: number;
  readonly promptTokensDelta: number;
  readonly leftCompletionTokens: number;
  readonly rightCompletionTokens: number;
  readonly completionTokensDelta: number;
  readonly leftLatencyMs: number;
  readonly rightLatencyMs: number;
  readonly latencyMsDelta: number;
  readonly leftOutcome: TrajectoryOutcome | null;
  readonly rightOutcome: TrajectoryOutcome | null;
  readonly outcomeChanged: boolean;
}

export interface TrajectoryForkDiffReport {
  readonly leftBranchId: string;
  readonly rightBranchId: string;
  readonly lcaTurnId: string | null;
  readonly divergenceTurnIndex: number;
  readonly leftPostDivergenceTurns: readonly TrajectoryTurnCheckpoint[];
  readonly rightPostDivergenceTurns: readonly TrajectoryTurnCheckpoint[];
  readonly toolCallDiff: readonly ToolCallSequenceDiffEntry[];
  readonly filePatchDiff: FilePatchDiffSummary;
  readonly metricsDelta: BranchMetricsDelta;
  readonly overrides: { readonly left: TrajectoryOverrideSpec; readonly right: TrajectoryOverrideSpec };
}

export function createTrajectoryStore(rootBranchId = "main", label = "Main trajectory", createdAtMs = 0): TrajectoryStoreState {
  return {
    rootBranchId,
    branches: {
      [rootBranchId]: { branchId: rootBranchId, label, parentBranchId: null, forkFromTurnId: null, headTurnId: null, overrideSpec: {}, createdAtMs },
    },
    checkpoints: {},
  };
}

export function appendTrajectoryCheckpoint(store: TrajectoryStoreState, input: AppendCheckpointInput): TrajectoryStoreState {
  const branch = store.branches[input.branchId];
  if (!branch) throw new Error(`Unknown trajectory branch "${input.branchId}".`);
  if (Object.prototype.hasOwnProperty.call(store.checkpoints, input.turnId)) {
    throw new Error(`Duplicate trajectory turnId "${input.turnId}".`);
  }
  const parentTurnId = branch.headTurnId;
  const parent = parentTurnId ? store.checkpoints[parentTurnId] : undefined;
  const checkpoint: TrajectoryTurnCheckpoint = {
    turnId: input.turnId,
    parentTurnId,
    branchId: input.branchId,
    depth: parent ? parent.depth + 1 : 0,
    createdAtMs: input.createdAtMs,
    ...(input.gitTreeSha ? { gitTreeSha: input.gitTreeSha } : {}),
    promptSummary: input.promptSummary,
    assistantSummary: input.assistantSummary,
    toolCalls: (input.toolCalls ?? []).map((call) => ({ ...call })),
    filePatches: (input.filePatches ?? []).map((patch) => ({ ...patch })),
    promptTokens: Math.max(0, input.promptTokens),
    completionTokens: Math.max(0, input.completionTokens),
    latencyMs: Math.max(0, input.latencyMs),
    outcome: input.outcome,
  };
  return {
    ...store,
    branches: { ...store.branches, [input.branchId]: { ...branch, headTurnId: input.turnId } },
    checkpoints: { ...store.checkpoints, [input.turnId]: checkpoint },
  };
}

export function forkTrajectoryAtTurn(store: TrajectoryStoreState, input: ForkTrajectoryInput): TrajectoryStoreState {
  const sourceCheckpoint = store.checkpoints[input.sourceTurnId];
  if (!sourceCheckpoint) throw new Error(`Cannot fork from unknown turn "${input.sourceTurnId}".`);
  if (Object.prototype.hasOwnProperty.call(store.branches, input.newBranchId)) {
    throw new Error(`Trajectory branch "${input.newBranchId}" already exists.`);
  }
  const newBranch: TrajectoryBranch = {
    branchId: input.newBranchId,
    label: input.label,
    parentBranchId: sourceCheckpoint.branchId,
    forkFromTurnId: sourceCheckpoint.turnId,
    headTurnId: sourceCheckpoint.turnId,
    overrideSpec: { ...input.overrideSpec },
    createdAtMs: input.createdAtMs,
  };
  return { ...store, branches: { ...store.branches, [input.newBranchId]: newBranch } };
}

export function getBranchLineage(store: TrajectoryStoreState, branchId: string): readonly TrajectoryTurnCheckpoint[] {
  const branch = store.branches[branchId];
  if (!branch) throw new Error(`Unknown trajectory branch "${branchId}".`);
  const reversed: TrajectoryTurnCheckpoint[] = [];
  const visited = new Set<string>();
  let cursor = branch.headTurnId;
  while (cursor !== null) {
    if (visited.has(cursor)) throw new Error(`Cycle detected in trajectory lineage at turn "${cursor}".`);
    visited.add(cursor);
    const node = store.checkpoints[cursor];
    if (!node) throw new Error(`Missing checkpoint "${cursor}" in branch "${branchId}".`);
    reversed.push(node);
    cursor = node.parentTurnId;
  }
  reversed.reverse();
  return reversed;
}

function collectCumulativePatches(turns: readonly TrajectoryTurnCheckpoint[]): Record<string, TrajectoryFilePatch> {
  const map: Record<string, TrajectoryFilePatch> = {};
  for (const turn of turns) {
    for (const patch of turn.filePatches) {
      const prior = map[patch.filePath];
      map[patch.filePath] = prior
        ? { filePath: patch.filePath, status: patch.status, linesAdded: prior.linesAdded + patch.linesAdded, linesRemoved: prior.linesRemoved + patch.linesRemoved, contentHash: patch.contentHash }
        : { ...patch };
    }
  }
  return map;
}

export function scrubTrajectoryToTurn(store: TrajectoryStoreState, branchId: string, targetTurnId: string): TrajectoryScrubSnapshot {
  const lineage = getBranchLineage(store, branchId);
  const stepIndex = lineage.findIndex((turn) => turn.turnId === targetTurnId);
  const checkpoint = stepIndex >= 0 ? lineage[stepIndex] : undefined;
  if (!checkpoint) throw new Error(`Turn "${targetTurnId}" is not on branch "${branchId}" lineage.`);
  return {
    branchId,
    stepIndex,
    totalSteps: lineage.length,
    checkpoint,
    cumulativeFilePatches: collectCumulativePatches(lineage.slice(0, stepIndex + 1)),
    canStepBack: stepIndex > 0,
    canStepForward: stepIndex + 1 < lineage.length,
  };
}

function diffToolSequences(leftTurns: readonly TrajectoryTurnCheckpoint[], rightTurns: readonly TrajectoryTurnCheckpoint[]): readonly ToolCallSequenceDiffEntry[] {
  const leftCalls = leftTurns.flatMap((turn) => turn.toolCalls);
  const rightCalls = rightTurns.flatMap((turn) => turn.toolCalls);
  const maxLen = Math.max(leftCalls.length, rightCalls.length);
  const entries: ToolCallSequenceDiffEntry[] = [];
  for (let i = 0; i < maxLen; i += 1) {
    const left = leftCalls[i];
    const right = rightCalls[i];
    if (left && right) {
      const identical = left.name === right.name && left.argsHash === right.argsHash && left.status === right.status;
      entries.push({ index: i, kind: identical ? "matched" : "changed", left, right });
    } else if (left) entries.push({ index: i, kind: "left_only", left });
    else if (right) entries.push({ index: i, kind: "right_only", right });
  }
  return entries;
}

function diffCumulativeFilePatches(leftTurns: readonly TrajectoryTurnCheckpoint[], rightTurns: readonly TrajectoryTurnCheckpoint[]): FilePatchDiffSummary {
  const leftMap = collectCumulativePatches(leftTurns);
  const rightMap = collectCumulativePatches(rightTurns);
  const allPaths = [...new Set([...Object.keys(leftMap), ...Object.keys(rightMap)])].sort();
  const onlyLeft: TrajectoryFilePatch[] = [];
  const onlyRight: TrajectoryFilePatch[] = [];
  const bothIdentical: string[] = [];
  const bothDifferent: { readonly filePath: string; readonly left: TrajectoryFilePatch; readonly right: TrajectoryFilePatch }[] = [];
  let leftLinesAdded = 0;
  let leftLinesRemoved = 0;
  let rightLinesAdded = 0;
  let rightLinesRemoved = 0;

  for (const filePath of allPaths) {
    const left = leftMap[filePath];
    const right = rightMap[filePath];
    if (left) {
      leftLinesAdded += left.linesAdded;
      leftLinesRemoved += left.linesRemoved;
    }
    if (right) {
      rightLinesAdded += right.linesAdded;
      rightLinesRemoved += right.linesRemoved;
    }
    if (left && !right) onlyLeft.push(left);
    else if (!left && right) onlyRight.push(right);
    else if (left && right) {
      if (left.status === right.status && left.contentHash === right.contentHash) bothIdentical.push(filePath);
      else bothDifferent.push({ filePath, left, right });
    }
  }
  return { onlyLeft, onlyRight, bothIdentical, bothDifferent, leftLinesAdded, leftLinesRemoved, rightLinesAdded, rightLinesRemoved };
}

export function diffTrajectoryBranches(store: TrajectoryStoreState, leftBranchId: string, rightBranchId: string): TrajectoryForkDiffReport {
  const leftBranch = store.branches[leftBranchId];
  const rightBranch = store.branches[rightBranchId];
  if (!leftBranch || !rightBranch) throw new Error(`Cannot diff unknown branch (${leftBranchId} vs ${rightBranchId}).`);
  const leftLineage = getBranchLineage(store, leftBranchId);
  const rightLineage = getBranchLineage(store, rightBranchId);
  const minLen = Math.min(leftLineage.length, rightLineage.length);

  let shared = 0;
  while (shared < minLen && leftLineage[shared]?.turnId === rightLineage[shared]?.turnId) shared += 1;
  const lcaTurnId = shared > 0 ? (leftLineage[shared - 1]?.turnId ?? null) : null;
  const leftPost = leftLineage.slice(shared);
  const rightPost = rightLineage.slice(shared);
  const sum = (turns: readonly TrajectoryTurnCheckpoint[], fn: (t: TrajectoryTurnCheckpoint) => number): number =>
    turns.reduce((acc, item) => acc + fn(item), 0);

  const leftPromptTokens = sum(leftPost, (t) => t.promptTokens);
  const rightPromptTokens = sum(rightPost, (t) => t.promptTokens);
  const leftCompletionTokens = sum(leftPost, (t) => t.completionTokens);
  const rightCompletionTokens = sum(rightPost, (t) => t.completionTokens);
  const leftLatencyMs = sum(leftPost, (t) => t.latencyMs);
  const rightLatencyMs = sum(rightPost, (t) => t.latencyMs);
  const leftOutcome = leftLineage.at(-1)?.outcome ?? null;
  const rightOutcome = rightLineage.at(-1)?.outcome ?? null;

  return {
    leftBranchId,
    rightBranchId,
    lcaTurnId,
    divergenceTurnIndex: shared,
    leftPostDivergenceTurns: leftPost,
    rightPostDivergenceTurns: rightPost,
    toolCallDiff: diffToolSequences(leftPost, rightPost),
    filePatchDiff: diffCumulativeFilePatches(leftPost, rightPost),
    metricsDelta: {
      leftPromptTokens,
      rightPromptTokens,
      promptTokensDelta: rightPromptTokens - leftPromptTokens,
      leftCompletionTokens,
      rightCompletionTokens,
      completionTokensDelta: rightCompletionTokens - leftCompletionTokens,
      leftLatencyMs,
      rightLatencyMs,
      latencyMsDelta: rightLatencyMs - leftLatencyMs,
      leftOutcome,
      rightOutcome,
      outcomeChanged: leftOutcome !== rightOutcome,
    },
    overrides: { left: leftBranch.overrideSpec, right: rightBranch.overrideSpec },
  };
}
