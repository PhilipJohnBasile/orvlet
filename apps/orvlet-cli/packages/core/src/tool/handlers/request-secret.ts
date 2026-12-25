// RequestSecret (specs/agent-secret-requests.md, row 3127, Wave 1E): the agent asks the user for
// one or more named secrets. The user enters them into a private masked card (or answers with a
// configured secret-provider reference, or hands off a secret already pasted in chat via `value`);
// values go straight to the owning Host, which stores them behind a one-use, project-bound, 24-hour
// reference or owner-only mode-0600 file(s). The model only ever receives the reference, file path(s),
// or one plain sentence; no entered, pasted, or resolved value ever appears in the tool result,
// transcript, or log.
import {
  REQUEST_SECRET_TOOL_NAME,
  RequestSecretInputJsonSchema,
  RequestSecretInputSchema,
  RequestSecretOutputJsonSchema,
  RequestSecretOutputSchema,
  type RequestSecretInput,
  type RequestSecretOutput,
} from "@orvlet/contracts";
import {
  SECRET_REQUEST_ANSWER_TIMEOUT_MS,
  getSecretRequestStore,
  type SecretRequestStoreAnswer,
} from "@orvlet/shared/pasted-secrets";
import type { ToolEntry, ToolHandler } from "../types.js";

// A test hook only: a real run proves the timeout note without waiting ten minutes.
const answerTimeoutMs = (): number => {
  const override = Number(process.env.ORVLET_SECRET_REQUEST_TIMEOUT_MS);
  return override > 0 ? override : SECRET_REQUEST_ANSWER_TIMEOUT_MS;
};

const DESCRIPTION = [
  "Ask the user for one or more secrets you need (an API key, token, login, or pairing code) and cannot get any other way.",
  "The user enters them in a private card (or selects a configured secret-provider reference). You never see any secret value: you receive a reference like {{secret:<id>}} for an approved command (usable once, only in this project, for 24 hours), or with delivery 'file' owner-only mode-0600 file path(s) to read in the next command.",
  "Use `fields` with `delivery: \"file\"` when collecting multiple values in one card (for example email with secret: false and password with secret: true). Pass `url` (https:// or http:// loopback) for a sign-in/setup page button. Pass `value` only to hand off a secret the user already pasted in chat without showing a redundant card.",
  "Give a short label and a plain reason. If the user declines or does not answer you get a plain note; do not ask again unless the user says so.",
].join("\n");

/** Files delivered in this process; the next command that names one removes it. */
const deliveredFiles = new Set<string>();

/** Removes every delivered secret file that this tool input names (called after the tool ran). */
export async function consumeDeliveredSecretFiles(input: unknown): Promise<void> {
  if (deliveredFiles.size === 0) return;
  const text = JSON.stringify(input) ?? "";
  const store = getSecretRequestStore();
  for (const path of [...deliveredFiles]) {
    if (!text.includes(JSON.stringify(path).slice(1, -1))) continue;
    deliveredFiles.delete(path);
    await store?.consumeFile(path).catch(() => undefined);
  }
}

function out(value: RequestSecretOutput): RequestSecretOutput {
  return RequestSecretOutputSchema.parse(value);
}

const requestSecretHandler: ToolHandler = async (rawInput, context) => {
  const input = RequestSecretInputSchema.parse(rawInput) as RequestSecretInput;
  const store = getSecretRequestStore();
  const delivery = input.delivery ?? "reference";
  const projectKey = context.workspaceIdentity?.trim() || context.workspaceRoot;

  let answer: SecretRequestStoreAnswer;
  if (input.value !== undefined) {
    // Direct handoff of a user-pasted chat secret: skip the redundant card and never echo `value`.
    if (!store) {
      return out({
        status: "unavailable",
        message: "This Orvlet cannot store the secret right now. Ask the user to set it up themselves.",
      });
    }
    answer = { kind: "value", value: input.value };
  } else {
    const ask = context.mcpElicitation?.handler;
    if (!store || !ask) {
      return out({
        status: "unavailable",
        message: "This Orvlet cannot ask the user for a secret here. Ask them to set it up themselves.",
      });
    }
    const timeout = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      timeout.abort();
    }, answerTimeoutMs());
    timer.unref?.();
    const onAbort = () => timeout.abort();
    context.abortSignal.addEventListener("abort", onAbort, { once: true });

    const requestedSchema = input.fields
      ? {
          type: "object",
          properties: Object.fromEntries(
            input.fields.map((field) => [
              field.name,
              {
                type: "string",
                title: field.label,
              },
            ]),
          ),
          required: input.fields.map((field) => field.name),
        }
      : {
          type: "object",
          properties: {
            secret_value: {
              type: "string",
              title: `${input.label} (secret)`,
              description: "Kept in your credential store, never in the conversation.",
            },
          },
          required: ["secret_value"],
        };
    const secretFieldOverrides = input.fields
      ? Object.fromEntries(
          input.fields.map((field) => [
            field.name,
            {
              secret: field.secret !== false,
              ...(field.placeholder ? { placeholder: field.placeholder } : {}),
            },
          ]),
        )
      : input.placeholder
        ? { secret_value: { secret: true, placeholder: input.placeholder } }
        : undefined;

    try {
      const result = await ask({
        mode: "form",
        serverName: "Orvlet",
        message: input.reason,
        requestedSchema,
        presentation: "secretRequest",
        delivery,
        ...(input.url ? { signInUrl: input.url } : {}),
        ...(secretFieldOverrides ? { secretFieldOverrides } : {}),
        signal: timeout.signal,
        deadlineAt: Date.now() + answerTimeoutMs(),
      });
      if (result.action === "accept") {
        if (input.fields) {
          const content = (result.content ?? {}) as Record<string, unknown>;
          const refs = result.secretReferences;
          const values: Record<string, string> = {};
          const references: Record<string, string> = {};
          let complete = true;
          for (const field of input.fields) {
            const ref = refs && Object.hasOwn(refs, field.name) ? refs[field.name] : undefined;
            const raw = Object.hasOwn(content, field.name) ? content[field.name] : undefined;
            if (typeof ref === "string" && ref.trim() !== "") {
              references[field.name] = ref.trim();
            } else if (typeof raw === "string" && raw !== "") {
              values[field.name] = raw;
            } else {
              complete = false;
              break;
            }
          }
          answer = complete
            ? {
                kind: "fields",
                values,
                ...(Object.keys(references).length > 0 ? { references } : {}),
              }
            : { kind: "cancelled" };
        } else {
          const ref = result.secretReferences?.secret_value;
          const value = (result.content as Record<string, unknown> | undefined)?.secret_value;
          answer =
            typeof ref === "string" && ref.trim() !== ""
              ? { kind: "reference", reference: ref.trim() }
              : typeof value === "string" && value !== ""
                ? { kind: "value", value }
                : { kind: "cancelled" };
        }
      } else {
        answer = timedOut
          ? { kind: "timeout" }
          : result.action === "decline"
            ? { kind: "declined" }
            : { kind: "cancelled" };
      }
    } catch {
      answer = timedOut ? { kind: "timeout" } : { kind: "cancelled" };
    } finally {
      clearTimeout(timer);
      context.abortSignal.removeEventListener("abort", onAbort);
    }
  }

  let failure = "";
  const stored = await store
    .store({
      requestId: `secret:${context.toolCallId}`,
      label: input.label,
      reason: input.reason,
      delivery,
      projectKey,
      ...(input.fields ? { fields: input.fields } : {}),
      ...(input.url ? { url: input.url } : {}),
      ...(input.placeholder ? { placeholder: input.placeholder } : {}),
      answer,
    })
    .catch((error: unknown) => {
      // Never leak raw secret text in error summaries.
      failure = error instanceof Error && input.value === undefined ? error.message.slice(0, 160) : "";
      return undefined;
    });
  if (!stored) {
    return out({
      status: "unavailable",
      message: `Orvlet could not store the secret. Nothing was saved.${failure ? ` (${failure})` : ""}`,
    });
  }
  if (!stored.ok) {
    const status =
      answer.kind === "declined" || answer.kind === "cancelled" || answer.kind === "timeout"
        ? answer.kind
        : "unavailable";
    return out({ status, message: stored.note });
  }
  if (stored.delivery === "file" && "files" in stored) {
    for (const filePath of Object.values(stored.files)) deliveredFiles.add(filePath);
    return out({
      status: "provided",
      delivery: "file",
      files: stored.files,
      expiresAt: stored.expiresAt,
      message: `The user provided ${input.label}. Read each field from its file path in \`files\` during your next command; each file is removed after that command.`,
    });
  }
  if (stored.delivery === "file") {
    deliveredFiles.add(stored.path);
    return out({
      status: "provided",
      delivery: "file",
      path: stored.path,
      expiresAt: stored.expiresAt,
      message: `The user provided ${input.label}. Read it from ${stored.path} in your next command; the file is removed after that command.`,
    });
  }
  return out({
    status: "provided",
    delivery: "reference",
    reference: stored.reference,
    expiresAt: stored.expiresAt,
    message: `The user provided ${input.label}. Put ${stored.reference} in a command you run; it is filled in once, only in this project, only after the user approves that command.`,
  });
};

export const requestSecretToolEntry: ToolEntry = {
  capability: "Ask the user for a secret and receive a one-use reference, never the value",
  requiresUserInteraction: true,
  metadata: {
    name: REQUEST_SECRET_TOOL_NAME,
    description: DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: false,
    requiresUserInteraction: true,
    sideEffectScope: "userInteraction",
    riskLevel: "low",
    // The private card is the user's decision; the call needs no other approval.
    needsApproval: false,
    providerVisible: true,
  },
  inputSchema: RequestSecretInputJsonSchema,
  outputSchema: RequestSecretOutputJsonSchema,
  runtimeInputSchema: RequestSecretInputSchema,
  runtimeOutputSchema: RequestSecretOutputSchema,
  handler: requestSecretHandler,
  permission: {
    permission: "userInteraction.askQuestion",
    reason: "RequestSecret asks the user in a private card before anything is stored",
    riskLevel: "low",
    sideEffectScope: "userInteraction",
    needsApproval: false,
    patternSources: ["none"],
    denyPriority: "beforeAsk",
  },
  resultBudget: { maxInlineBytes: 4_096, maxModelBytes: 4_096, strategy: "truncate" },
  timeout: { kind: "none" },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "The secret request was cancelled" },
  trace: { required: true, propagateToAdapters: false, recordInput: "summary", recordOutput: "summary" },
};
