import {
  councilPresetIdSchema,
  type CouncilPresetId,
  type CouncilProtocol,
  type CrossLabRosterPresetId,
} from "@orvlet/shared/model-comparisons";

const CROSS_LAB_SLASH_PRESETS: Readonly<Record<string, CrossLabRosterPresetId>> = {
  "5x5": "research-ml-5x5",
  "5x5-research": "research-ml-5x5",
  "5x5-architecture": "architecture-security-5x5",
  "5x5-ux": "product-ux-5x5",
  "5x5-custom": "custom-5x5",
};

export type V4VisibleSlashCommand =
  | {
      kind: "council";
      prompt: string;
      preset?: CouncilPresetId;
      protocol?: CouncilProtocol;
      rosterPresetId?: CrossLabRosterPresetId;
      displayText: string;
    }
  | {
      kind: "compact";
      displayText: string;
    }
  | {
      /** specs/composer-and-thread-ergonomics.md: in-place `/clear` fresh provider session cut. */
      kind: "clear";
      displayText: string;
    }
  | {
      /** specs/model-cost-and-budgets.md "/cost" and "/session": local panels; nothing is sent to the model. */
      kind: "cost" | "session";
      displayText: string;
    }
  | {
      /**
       * specs/context-and-doctor.md, specs/request-inspector.md, specs/rate-limits-and-reset.md:
       * local panels; nothing is sent to the model.
       */
      kind: "context" | "doctor" | "request" | "limits";
      displayText: string;
    }
  | {
      /** specs/composer-resume-session.md: opens the session picker; nothing is sent to the model. */
      kind: "resume";
      displayText: string;
    }
  | {
      kind: "planShortcut";
      task: string;
      displayText: string;
    }
  | {
      kind: "unsupportedPlanShortcut";
      task: string;
      displayText: string;
    }
  | {
      kind: "sendGoalCommand";
      objective: string;
      displayText: string;
    }
  | {
      kind: "resumeGoal";
      displayText: string;
    }
  | {
      kind: "emptyGoal";
      displayText: string;
    }
  | {
      kind: "unsupportedGoal";
      action: string;
      displayText: string;
    };

interface V4VisibleSlashCommandParseOptions {
  contextAttachmentCount?: number;
}

interface SelectionSideSlashCommand {
  command: "side" | "btw";
  text: string;
  displayText: string;
}

interface SelectionSideSlashCommandParseOptions {
  contextAttachmentCount?: number;
  /** The CLI catalog uses the same name order; a CLI Command with the same name takes priority, and it is not for App consumption. */
  enabledCommandNames?: readonly string[];
}

const GOAL_COMMAND_RE = /^\/(?:goal|target)(?:\s|$)/i;

export function parseV4VisibleSlashCommand(
  content: string,
  attachments: readonly unknown[] = [],
  options: V4VisibleSlashCommandParseOptions = {},
): V4VisibleSlashCommand | null {
  const displayText = content.trim();
  if (!displayText.startsWith("/")) return null;
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(displayText);
  if (!match) return null;
  const commandName = match[1]?.toLowerCase() ?? "";
  const args = match[2]?.trim() ?? "";

  if (commandName === "plan") {
    const hasUnsupportedPayload =
      attachments.length > 0 || (options.contextAttachmentCount ?? 0) > 0;
    return {
      kind: hasUnsupportedPayload ? "unsupportedPlanShortcut" : "planShortcut",
      task: args,
      displayText,
    };
  }

  if (attachments.length > 0 || (options.contextAttachmentCount ?? 0) > 0) {
    return null;
  }

  if (commandName === "council") {
    const flag = /^--preset\s+(\S+)(?:\s+([\s\S]*))?$/.exec(args);
    const crossLabPreset = flag?.[1] ? CROSS_LAB_SLASH_PRESETS[flag[1].toLowerCase()] : undefined;
    if (crossLabPreset) {
      return {
        kind: "council",
        prompt: flag?.[2]?.trim() ?? "",
        protocol: "cross-lab-5x5",
        rosterPresetId: crossLabPreset,
        displayText,
      };
    }
    const preset = councilPresetIdSchema.safeParse(flag?.[1]);
    if (preset.success) {
      return { kind: "council", prompt: flag?.[2]?.trim() ?? "", preset: preset.data, displayText };
    }
    return { kind: "council", prompt: args, displayText };
  }

  if (commandName === "compact" || commandName === "compress") {
    return { kind: "compact", displayText };
  }
  if (commandName === "clear" && !args) {
    return { kind: "clear", displayText };
  }
  if (commandName === "resume" && !args && attachments.length === 0) {
    return { kind: "resume", displayText };
  }
  if ((commandName === "cost" || commandName === "session") && !args) {
    return { kind: commandName, displayText };
  }
  if (
    (commandName === "context" || commandName === "doctor" || commandName === "request" || commandName === "limits") &&
    !args
  ) {
    return { kind: commandName, displayText };
  }
  if (commandName !== "goal" && commandName !== "target") {
    return null;
  }
  if (!args) return { kind: "emptyGoal", displayText };

  const action = args.split(/\s+/, 1)[0]?.toLowerCase() ?? "";
  if (action === "resume") return { kind: "resumeGoal", displayText };
  if (action === "pause" || action === "clear" || action === "show") {
    return { kind: "unsupportedGoal", action, displayText };
  }
  const objective = action === "replace" ? args.replace(/^replace\s*/i, "").trim() : args;
  if (!objective) return { kind: "emptyGoal", displayText };
  return { kind: "sendGoalCommand", objective, displayText };
}

/**
 * Parse the first input by selecting the second-screen command.
 *
 * This is the App layer's full entry point and the consumer's door: it only accepts the full text, and only when there are no attached/structured
 * parameters does it trim the leading and trailing whitespace, retaining the whitespace and line breaks inside the original text, avoiding rewriting the user's original text.
 */
export function parseSelectionSideSlashCommand(
  content: string,
  attachments: readonly unknown[] = [],
  options: SelectionSideSlashCommandParseOptions = {},
): SelectionSideSlashCommand | null {
  if (attachments.length > 0 || (options.contextAttachmentCount ?? 0) > 0) return null;
  const displayText = content.trim();
  const match = /^\/(side|btw)(?:\s+([\s\S]*))?$/i.exec(displayText);
  if (!match) return null;
  const command = match[1]?.toLowerCase() as SelectionSideSlashCommand["command"] | undefined;
  const enabledNames = options.enabledCommandNames;
  if (
    enabledNames &&
    !enabledNames.some((name) => name.trim().replace(/^\/+/, "").toLowerCase() === command)
  ) {
    return null;
  }
  const text = match[2]?.trim() ?? "";
  if (!text || !command) return null;
  return { command, text, displayText };
}

export function v4QueuedCommandText(kind: "sendText" | "sendGoalCommand", text: string): string {
  if (kind !== "sendGoalCommand") return text;
  const trimmed = text.trim();
  if (!trimmed) return text;
  return GOAL_COMMAND_RE.test(trimmed) ? text : `/goal ${trimmed}`;
}


export function parseDesktopCatalogCommand(text: string) {
  const match = /^\/(help|mode|effort|skill|rewind|dwf)(?:\s+([\s\S]+))?$/iu.exec(text.trim());
  if (!match?.[1]) return null;
  const name = match[1].toLowerCase();
  const args = match[2]?.trim();
  if (name === "dwf" && args) {
    const [verb, runId, ...extra] = args.split(/\s+/u);
    const action = verb?.toLowerCase();
    if (extra.length === 0 && (action === "cancel" || (action === "resume" && runId))) {
      return { name, valid: true, workflow: { action, runId } } as const;
    }
  }
  return { name, valid: !args || (name === "dwf" && args.toLowerCase() === "list") };
}
