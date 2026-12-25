// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Parses repeatable `--option key=value` and `--model-options <json>` flags for
 * `orvlet thread start` (specs/thread-cli.md, WS-2E).
 */

export type ThreadModelOptionValue = string | number | boolean;
export type ThreadModelOptions = Record<string, ThreadModelOptionValue>;

const MAX_MODEL_OPTIONS = 32;
const MAX_KEY_LENGTH = 128;
const MAX_STRING_LENGTH = 1024;
const CANONICAL_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u;

function coerceOptionValue(raw: string): ThreadModelOptionValue {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (CANONICAL_NUMBER.test(raw)) {
    const numeric = Number(raw);
    if (Number.isFinite(numeric)) return numeric;
  }
  return raw;
}

function addOption(
  target: ThreadModelOptions,
  rawKey: string,
  value: ThreadModelOptionValue,
): string | null {
  const key = rawKey.trim();
  if (!key || key.length > MAX_KEY_LENGTH) {
    return `Model option key "${rawKey}" must be 1 to ${MAX_KEY_LENGTH} characters.`;
  }
  if (Object.hasOwn(target, key)) {
    return `Duplicate model option key "${key}".`;
  }
  if (typeof value === "string" && value.length > MAX_STRING_LENGTH) {
    return `Model option "${key}" exceeds ${MAX_STRING_LENGTH} characters.`;
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    return `Model option "${key}" must be a finite number.`;
  }
  if (Object.keys(target).length >= MAX_MODEL_OPTIONS) {
    return `At most ${MAX_MODEL_OPTIONS} model options are allowed.`;
  }
  target[key] = value;
  return null;
}

export function extractThreadModelOptions(
  args: readonly string[],
): { modelOptions?: ThreadModelOptions; rest: string[] } | { error: string } {
  const rest: string[] = [];
  const options: ThreadModelOptions = {};
  let hasAny = false;
  let seenJsonFlag = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (arg === "--option" || arg.startsWith("--option=")) {
      const pair = arg === "--option" ? args[index + 1] : arg.slice("--option=".length);
      if (arg === "--option") index += 1;
      if (!pair) return { error: "--option needs key=value." };
      const eq = pair.indexOf("=");
      if (eq <= 0) return { error: `--option must use key=value syntax (got "${pair}").` };
      const key = pair.slice(0, eq);
      const rawValue = pair.slice(eq + 1);
      const issue = addOption(options, key, coerceOptionValue(rawValue));
      if (issue) return { error: issue };
      hasAny = true;
      continue;
    }

    if (arg === "--model-options" || arg.startsWith("--model-options=")) {
      if (seenJsonFlag) return { error: "--model-options was given twice." };
      seenJsonFlag = true;
      const rawJson =
        arg === "--model-options" ? args[index + 1] : arg.slice("--model-options=".length);
      if (arg === "--model-options") index += 1;
      if (!rawJson) return { error: "--model-options needs a JSON object." };
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawJson);
      } catch {
        return { error: "--model-options must be valid JSON." };
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { error: "--model-options must be a JSON object." };
      }
      for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof val !== "string" && typeof val !== "number" && typeof val !== "boolean") {
          return {
            error: `Model option "${key}" must be a string, number, or boolean.`,
          };
        }
        const issue = addOption(options, key, val);
        if (issue) return { error: issue };
        hasAny = true;
      }
      continue;
    }

    rest.push(arg);
  }

  return { ...(hasAny ? { modelOptions: options } : {}), rest };
}
