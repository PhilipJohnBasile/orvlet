import {
  bashOutputDisplaySchema,
  executionOutputPreviewSchema,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { TaskChatToolCallTreeNode } from "@/lib/toolCallTree.js";

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function getExecuteContentParts(input: unknown): {
  executionCommand?: string;
} {
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.length === 0) {
      return {};
    }

    const shellMatch = trimmed.match(
      /^(?:\/bin\/)?(?<tool>zsh|bash|sh)\s+-lc\s+(?<command>[\s\S]+)$/i,
    );
    if (shellMatch?.groups) {
      return {
        executionCommand: shellMatch.groups.command?.trim() || undefined,
      };
    }

    return {
      executionCommand: trimmed,
    };
  }

  if (Array.isArray(input) && input.every((item) => typeof item === "string")) {
    const parts = input.map((item) => item.trim()).filter(Boolean);
    if (parts.length === 0) {
      return {};
    }

    const shellCommandIndex = parts.findIndex((part) => part === "-lc");
    if (shellCommandIndex >= 0) {
      return {
        executionCommand: parts[shellCommandIndex + 1] || undefined,
      };
    }

    return {
      executionCommand: parts.slice(1).join(" ") || undefined,
    };
  }

  if (typeof input !== "object" || input === null) {
    return {};
  }

  const record = input as Record<string, unknown>;
  if (typeof record.command === "string" && record.command.trim().length > 0) {
    return getExecuteContentParts(record.command);
  }

  if (typeof record.cmd === "string" && record.cmd.trim().length > 0) {
    return getExecuteContentParts(record.cmd);
  }

  if (typeof record.script === "string" && record.script.trim().length > 0) {
    return getExecuteContentParts(record.script);
  }

  const parsedCommand = record.parsed_cmd;
  if (Array.isArray(parsedCommand)) {
    for (const item of parsedCommand) {
      if (typeof item === "string") {
        const parts = getExecuteContentParts(item);
        if (parts.executionCommand) {
          return parts;
        }
        continue;
      }

      if (typeof item !== "object" || item === null) {
        continue;
      }

      const parsedRecord = item as Record<string, unknown>;
      const executionCommand =
        typeof parsedRecord.cmd === "string" && parsedRecord.cmd.trim().length > 0
          ? parsedRecord.cmd.trim()
          : typeof parsedRecord.command === "string" && parsedRecord.command.trim().length > 0
            ? parsedRecord.command.trim()
            : typeof parsedRecord.script === "string" && parsedRecord.script.trim().length > 0
              ? parsedRecord.script.trim()
              : undefined;

      if (executionCommand) {
        return { executionCommand };
      }
    }
  }

  return {};
}

function readFirstStringField(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const candidate = record[key];
    if (typeof candidate !== "string") {
      continue;
    }

    const trimmed = candidate.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }

  return undefined;
}

export function extractExecuteResultText(output: unknown): string | null {
  if (output == null) {
    return null;
  }

  if (typeof output === "string") {
    const trimmed = output.trim();
    return trimmed.length > 0 ? output : null;
  }

  if (Array.isArray(output)) {
    const pieces = output
      .map((item) => extractExecuteResultText(item))
      .filter((item): item is string => item != null);
    return pieces.length > 0 ? pieces.join("\n") : null;
  }

  if (isPlainRecord(output)) {
    const directText = readFirstStringField(output, [
      "output",
      "text",
      "content",
      "result",
      "stdout",
      "message",
    ]);
    if (directText) {
      return directText;
    }

    const rawOutput = output.rawOutput;
    if (rawOutput !== undefined) {
      const nestedText = extractExecuteResultText(rawOutput);
      if (nestedText) {
        return nestedText;
      }
    }

    const content = output.content;
    if (Array.isArray(content)) {
      const contentText = content
        .map((item) => {
          if (typeof item === "string") {
            return item.trim();
          }

          if (isPlainRecord(item)) {
            return (
              readFirstStringField(item, [
                "output",
                "text",
                "content",
                "result",
                "stdout",
                "message",
              ]) ?? ""
            );
          }

          return "";
        })
        .filter(Boolean)
        .join("\n");
      if (contentText.length > 0) {
        return contentText;
      }
    }
  }

  if (typeof output === "number" || typeof output === "boolean" || typeof output === "bigint") {
    return String(output);
  }

  return null;
}

/** The single display projection used by the Bash card and its window-local recording owner. */
export function readExecuteOutput(
  toolCall: TaskChatToolCallTreeNode["toolCall"],
  isRunning: boolean,
  errorText?: string,
) {
  const outputText = extractExecuteResultText(toolCall.output);
  const rawOutputText = isPlainRecord(toolCall.raw)
    ? extractExecuteResultText(toolCall.raw.rawOutput)
    : null;
  const raw = isPlainRecord(toolCall.raw) ? toolCall.raw : undefined;
  const display = bashOutputDisplaySchema.safeParse(raw?.display);
  const outputDisplay = display.success ? display.data : undefined;
  const resultText = outputDisplay?.output ?? outputText ?? rawOutputText;
  const preview = isRunning
    ? executionOutputPreviewSchema.safeParse(raw?.outputPreview)
    : undefined;
  const outputPreview = preview?.success ? preview.data : undefined;
  const failureVisibleText =
    toolCall.status === "failed" ? (errorText ?? resultText ?? undefined) : undefined;
  return {
    resultText,
    outputPreview,
    failureVisibleText,
    outputRawText: outputPreview?.fullText ?? failureVisibleText ?? resultText ?? "",
  };
}
