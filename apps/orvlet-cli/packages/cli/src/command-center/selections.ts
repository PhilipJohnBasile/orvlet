import type { TuiSelection, TuiSelectionItem } from "@orvlet/tui";
import type {
  CommandCenterCheckpoint,
  CommandCenterSession,
  CommandCenterTarget,
} from "./types.js";
import { formatTime, shortId, shortText } from "./utils.js";

const COMPOSER_SELECTION_PLACEMENT = "composer";

export interface ResumePickerOptions {
  /** Every directory instead of the current one. */
  all: boolean;
  /** Every folder of the current Git repository, its linked worktrees included (row 2419). */
  repo?: boolean;
  sort: "updated" | "created";
}

/**
 * `/resume`, `/resume --all`, `/resume --sort created` open the picker (specs/tui.md, "Resume
 * picker"); anything else is a session id and resumes directly (undefined).
 */
export function parseResumePickerArgs(args: string): ResumePickerOptions | undefined {
  const words = args.trim().split(/\s+/u).filter(Boolean);
  const options: ResumePickerOptions = { all: false, sort: "updated" };
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (word === "--all") options.all = true;
    else if (word === "--repo") options.repo = true;
    else if (word === "--sort" && (words[index + 1] === "created" || words[index + 1] === "updated")) {
      options.sort = words[index + 1] as ResumePickerOptions["sort"];
      index += 1;
    } else return undefined;
  }
  return options;
}

function timeOf(value: Date | number | string | undefined): number {
  if (value === undefined) return 0;
  const time = value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(time) ? time : 0;
}

export function buildSessionSelection(
  sessions: CommandCenterSession[],
  options: ResumePickerOptions = { all: false, sort: "updated" },
): TuiSelection {
  const order = (left: CommandCenterSession, right: CommandCenterSession) =>
    options.sort === "created"
      ? timeOf(right.createdAt) - timeOf(left.createdAt)
      : timeOf(right.updatedAt) - timeOf(left.updatedAt);
  const sorted = [...sessions].sort(order);
  const grouped = options.all || options.repo === true ? groupByRepository(sorted, order) : sorted;
  const scope = options.repo ? "this repository" : options.all ? "all directories" : undefined;
  return {
    emptyMessage: options.repo
      ? "No saved sessions found for this repository."
      : options.all
        ? "No saved sessions found."
        : "No saved sessions found for this directory.",
    help: "Type to filter, Up/Down choose, Enter resumes, Esc cancels",
    items: grouped.map(sessionToSelectionItem),
    placement: COMPOSER_SELECTION_PLACEMENT,
    prompt: scope ? `Choose a session to resume (${scope}).` : "Choose a session to resume.",
    title: options.sort === "created" ? "Resume Session (by creation)" : "Resume Session",
  };
}

/**
 * One group per Git repository (a main checkout and its linked worktrees together) or, outside a
 * repository, per folder. The group with the newest session comes first; inside a group the sort applies.
 */
export function groupByRepository(
  sorted: CommandCenterSession[],
  order: (left: CommandCenterSession, right: CommandCenterSession) => number,
): CommandCenterSession[] {
  const groups = new Map<string, CommandCenterSession[]>();
  for (const session of sorted) {
    const key = session.repository?.key ?? `folder:${session.directory}`;
    groups.set(key, [...(groups.get(key) ?? []), session]);
  }
  return [...groups.values()]
    .map((members) => [...members].sort(order))
    .sort((left, right) => order(left[0]!, right[0]!))
    .flat();
}

function sessionToSelectionItem(session: CommandCenterSession): TuiSelectionItem {
  const forkMeta = session.parentId ? `fork of ${shortId(session.parentId)}` : "root";
  const created = session.createdAt === undefined ? "" : ` · created ${formatTime(session.createdAt)}`;
  return {
    command: `/resume ${session.id}`,
    id: session.id,
    // A pasted pull request address, `owner/repo#12` or number filters to the session that created it.
    keywords: [
      session.directory,
      session.title,
      session.id,
      session.parentId ?? "",
      session.repository?.name ?? "",
      ...(session.pullRequests ?? []).flatMap((link) => [link.url, `${link.owner}/${link.repo}#${link.number}`, `#${link.number}`]),
    ],
    meta: `updated ${formatTime(session.updatedAt)}${created} | ${forkMeta}`,
    primary: session.title || session.id,
    secondary: `${shortId(session.id)} | ${session.repository ? `${session.repository.name} | ` : ""}${session.directory}${session.pullRequests?.length ? ` | ${session.pullRequests.map((link) => `PR ${link.owner}/${link.repo}#${link.number}`).join(", ")}` : ""}`,
  };
}

export function buildCheckpointSelection(
  action: "fork" | "rewind",
  checkpoints: CommandCenterCheckpoint[],
): TuiSelection {
  const verb = action === "fork" ? "fork from" : "rewind to";
  return {
    emptyMessage: "No workspace checkpoints are available yet.",
    help: `Type to filter, Up/Down choose, Enter ${verb}, Esc cancels`,
    items: checkpoints.map((checkpoint) => checkpointToSelectionItem(action, checkpoint)),
    ...(action === "rewind" ? { placement: COMPOSER_SELECTION_PLACEMENT } : {}),
    prompt: `Choose a checkpoint to ${verb}.`,
    title: action === "fork" ? "Fork From Checkpoint" : "Rewind To Checkpoint",
  };
}

function checkpointToSelectionItem(
  action: "fork" | "rewind",
  checkpoint: CommandCenterCheckpoint,
): TuiSelectionItem {
  const fileCount =
    checkpoint.fileCount === undefined
      ? "unknown files"
      : `${checkpoint.fileCount} file${checkpoint.fileCount === 1 ? "" : "s"}`;
  const compact = checkpoint.coveredByCompact
    ? ` | compact ${checkpoint.compactBoundaryId ?? "covered"}`
    : "";
  const preview = checkpoint.preview ?? `message ${shortId(checkpoint.messageId)}`;
  return {
    command: `/${action} ${checkpoint.checkpointId}`,
    id: checkpoint.checkpointId,
    keywords: [
      checkpoint.messageId,
      checkpoint.scope,
      checkpoint.compactBoundaryId ?? "",
      checkpoint.preview ?? "",
    ],
    meta: `${fileCount} | ${formatTime(checkpoint.createdAt)}${compact}`,
    primary: preview,
    secondary: shortId(checkpoint.checkpointId),
  };
}

export function buildTargetReplaceSelection(
  existing: CommandCenterTarget,
  objective: string,
): TuiSelection {
  return {
    emptyMessage: "No goal replacement actions are available.",
    help: "Enter replaces the current goal, Esc cancels",
    items: [
      {
        command: `/goal replace ${objective}`,
        id: "replace-goal",
        keywords: [objective, existing.objective],
        meta: `Current: ${shortText(existing.objective, 80)}`,
        primary: "Replace current goal",
        secondary: shortText(objective, 100),
      },
    ],
    prompt: "Replace the current goal?",
    title: "Replace Goal",
  };
}
