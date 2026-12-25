// Pasted secret placeholders in a tool call (specs/pasted-secret-vault.md, row 2619). The model, the approval
// prompt and the transcript see `{{secret:<id>}}`; the handler of an approved call gets the value, unless the tool
// sends its input off this Mac and is not the shell (then the placeholder stays, like the privacy filter's tool egress), and the output
// has the value masked again.
import {
  createPastedSecretStreamMasker,
  fillPastedSecrets,
  getPastedSecretResolver,
  maskPastedSecrets,
  pastedSecretIdsIn,
} from "@orvlet/shared/pasted-secrets";
import type { ExecutionOutputMask, SessionEvent } from "@orvlet/contracts";
import type { ToolEntry } from "../types.js";
import type { ToolExecutorDeps } from "./types.js";

export interface FilledToolInput {
  input: unknown;
  values: ReadonlyMap<string, string>;
}

export async function fillToolInputSecrets(
  deps: Pick<ToolExecutorDeps, "executionPort" | "getWorkspaceRoot" | "workspaceIdentity">,
  entry: ToolEntry,
  input: unknown,
): Promise<FilledToolInput> {
  const none: FilledToolInput = { input, values: new Map() };
  const ids = pastedSecretIdsIn(input);
  const resolve = getPastedSecretResolver();
  if (ids.size === 0 || !resolve) return none;
  // A shell command the user approved is the one place a pasted key is meant to be used, network or not: the
  // approval prompt shows the exact command with its placeholder. Every other tool that sends its input off this
  // Mac keeps the placeholder, as the privacy filter does.
  if (entry.resolvePrivacyEgress && entry.metadata.name !== "Bash") {
    let destination: string | undefined;
    try {
      destination = await entry.resolvePrivacyEgress(input, {
        executionPort: deps.executionPort,
        workspaceRoot: deps.getWorkspaceRoot(),
        ...(deps.workspaceIdentity ? { workspaceIdentity: deps.workspaceIdentity } : {}),
      });
    } catch {
      destination = "an unknown destination";
    }
    if (destination) return none;
  }
  const values = new Map<string, string>();
  for (const id of ids) {
    const value = await resolve(id, deps.workspaceIdentity?.trim() || deps.getWorkspaceRoot()).catch(() => undefined);
    if (value) values.set(id, value);
  }
  return values.size === 0 ? none : { input: fillPastedSecrets(input, values), values };
}

export function maskToolOutputSecrets<T>(output: T, values: ReadonlyMap<string, string>): T {
  return maskPastedSecrets(output, values) as T;
}

/**
 * The call-private capability the Bash adapter uses to sanitize live output at its writer. The
 * factory holds an immutable copy of the resolved entries and hands each execution attempt its own
 * streaming state, so a retry or an auto-background transition never reuses a partial carry and no
 * reader ever holds the value map.
 */
export function createToolSecretOutputMask(
  values: ReadonlyMap<string, string>,
): ExecutionOutputMask | undefined {
  if (values.size === 0) return undefined;
  const snapshot = new Map(values);
  return {
    createStream: () => createPastedSecretStreamMasker(snapshot),
  };
}

/** Normalize failure data before hooks, model output, logging and existing telemetry see it. */
function maskToolSecretData(input: unknown, values: ReadonlyMap<string, string>): unknown {
  if (values.size === 0) return input;
  const active = new WeakSet<object>();
  const text = (value: string) => maskToolOutputSecrets(value, values);
  const clean = (value: unknown): unknown => {
    if (typeof value === "string") return text(value);
    if (typeof value === "function") return undefined;
    if (!value || typeof value !== "object") return value;
    if (active.has(value)) return "[Circular error data]";
    if (value instanceof Date) return new Date(value.getTime());
    active.add(value);
    try {
      if (Array.isArray(value)) return value.map(clean);
      const result = value instanceof Error ? new Error() : {};
      // Data properties only: an error's accessor or custom serializer must not bypass masking.
      for (const key of Object.getOwnPropertyNames(value)) {
        const property = Object.getOwnPropertyDescriptor(value, key);
        if (!property || !("value" in property) || typeof property.value === "function") continue;
        Object.defineProperty(result, text(key), {
          value: clean(property.value), enumerable: property.enumerable, configurable: true, writable: true,
        });
      }
      if (value instanceof Error && result instanceof Error) {
        result.name = text(value.name);
        result.message = text(value.message);
        result.stack = typeof value.stack === "string" ? text(value.stack) : undefined;
      }
      return result;
    } finally { active.delete(value); }
  };
  return clean(input);
}

export function maskToolErrorSecrets(error: unknown, values: ReadonlyMap<string, string>): unknown {
  if (values.size === 0) return error;
  try {
    const result = maskToolSecretData(error, values);
    return error instanceof Error || typeof result === "string"
      ? result : new Error("Tool execution failed", { cause: result });
  } catch {
    // Exotic thrown objects cannot force unmasked data into a failure sink.
    return new Error("Tool execution failed");
  }
}

/** Keep the event envelope and admission clock intact while masking live tool data. */
export function maskToolEventSecrets(event: SessionEvent, values: ReadonlyMap<string, string>): SessionEvent {
  if (values.size === 0) return event;
  return { ...event, payload: maskToolSecretData(event.payload, values) } as SessionEvent;
}
