// MCP elicitation payloads (specs/mcp-elicitation.md). Pure: parses a server's `requestedSchema`
// into bounded form fields, validates form answers, and validates URL-mode requests. Used by the
// MCP adapter, the core runtime and desktop interactions so each boundary applies the same rules.
import { z } from "zod";
import {
  displayMcpElicitationText as displayText,
  MCP_ELICITATION_MAX_MESSAGE_CHARS,
  MCP_ELICITATION_MAX_NAME_CHARS,
  MCP_ELICITATION_MAX_TEXT_CHARS,
  McpElicitationSchemaError,
} from "./mcp-elicitation-common.js";
import {
  MCP_ELICITATION_MAX_FIELDS,
  MCP_ELICITATION_MAX_OPTIONS,
  parseMcpElicitationSchema,
} from "./mcp-elicitation-form-schema.js";
import {
  isValidSecretRequestUrl,
  parseSecretRequestUrl,
  SECRET_REQUEST_URL_MAX,
} from "./secret-request-schema.js";
export {
  MCP_ELICITATION_MAX_FIELDS,
  MCP_ELICITATION_MAX_OPTIONS,
  parseMcpElicitationSchema,
} from "./mcp-elicitation-form-schema.js";
export {
  MCP_ELICITATION_MAX_MESSAGE_CHARS,
  MCP_ELICITATION_MAX_NAME_CHARS,
  MCP_ELICITATION_MAX_TEXT_CHARS,
  McpElicitationSchemaError,
} from "./mcp-elicitation-common.js";
export {
  buildMcpElicitationUrl,
  MCP_ELICITATION_MAX_ID_CHARS,
  MCP_ELICITATION_MAX_URL_CHARS,
  mcpElicitationUrlSchema,
} from "./mcp-elicitation-url.js";
export type { McpElicitationUrl } from "./mcp-elicitation-url.js";

/** Tool name of the elicitation ask in the permission broker and the v4 projection. */
export const MCP_ELICITATION_TOOL_NAME = "McpElicitation";

/**
 * Tool name of an ACP agent's `elicitation/create` ask (specs/external-agents.md, row 3105).
 * The form and URL payloads are the same bounded shapes as an MCP elicitation; only the source
 * label and the broker route differ.
 */
export const ACP_ELICITATION_TOOL_NAME = "AcpElicitation";

export const MCP_ELICITATION_MAX_STRING_VALUE_CHARS = 10_000;

export type McpElicitationAction = "accept" | "decline" | "cancel";

const optionSchema = z.object({ value: z.string(), label: z.string() }).strict();

const baseFieldShape = {
  name: z.string().min(1).max(MCP_ELICITATION_MAX_NAME_CHARS),
  title: z.string().max(MCP_ELICITATION_MAX_TEXT_CHARS),
  description: z.string().max(MCP_ELICITATION_MAX_TEXT_CHARS).optional(),
  required: z.boolean(),
  /** The name or title looks like a secret (password, token, API key…): masked and warned. */
  sensitive: z.boolean().optional(),
};

export const mcpElicitationFieldSchema = z.discriminatedUnion("kind", [
  z
    .object({
      ...baseFieldShape,
      kind: z.literal("text"),
      format: z.enum(["email", "uri", "date", "date-time"]).optional(),
      minLength: z.number().int().nonnegative().optional(),
      maxLength: z.number().int().nonnegative().optional(),
      placeholder: z.string().max(MCP_ELICITATION_MAX_TEXT_CHARS).optional(),
      default: z.string().optional(),
    })
    .strict(),
  z
    .object({
      ...baseFieldShape,
      kind: z.literal("number"),
      integer: z.boolean(),
      minimum: z.number().optional(),
      maximum: z.number().optional(),
      default: z.number().optional(),
    })
    .strict(),
  z
    .object({
      ...baseFieldShape,
      kind: z.literal("boolean"),
      default: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      ...baseFieldShape,
      kind: z.literal("choice"),
      options: z.array(optionSchema).min(1).max(MCP_ELICITATION_MAX_OPTIONS),
      default: z.string().optional(),
    })
    .strict(),
  z
    .object({
      ...baseFieldShape,
      kind: z.literal("multiChoice"),
      options: z.array(optionSchema).min(1).max(MCP_ELICITATION_MAX_OPTIONS),
      minItems: z.number().int().nonnegative().optional(),
      maxItems: z.number().int().nonnegative().optional(),
      default: z.array(z.string()).optional(),
    })
    .strict(),
]);
export type McpElicitationField = z.infer<typeof mcpElicitationFieldSchema>;

/** What the approval UI receives: the server, its message and the normalized fields. */
export const mcpElicitationFormSchema = z
  .object({
    serverName: z.string().min(1).max(MCP_ELICITATION_MAX_NAME_CHARS),
    message: z.string().max(MCP_ELICITATION_MAX_MESSAGE_CHARS),
    fields: z.array(mcpElicitationFieldSchema).max(MCP_ELICITATION_MAX_FIELDS),
    /** Who asks: an MCP server (default) or an external ACP agent. */
    source: z.enum(["mcp", "agent"]).optional(),
    /** Explicit adapter-selected question semantics, not inferred from an arbitrary schema. */
    presentation: z.enum(["askUserQuestion", "secretRequest"]).optional(),
    /** Optional validated sign-in/setup URL for `presentation: "secretRequest"` cards. */
    signInUrl: z
      .string()
      .min(1)
      .max(SECRET_REQUEST_URL_MAX)
      .refine(isValidSecretRequestUrl)
      .optional(),
    /** Secret delivery mode shown on `presentation: "secretRequest"` cards so privacy copy stays accurate. */
    delivery: z.enum(["reference", "file"]).optional(),
    recovery: z.literal("awaiting-reissue").optional(),
    /** When the tool call that asked ends (epoch ms); the form shows the time left. */
    expiresAt: z.number().int().positive().optional(),
  })
  .strict();
export type McpElicitationForm = z.infer<typeof mcpElicitationFormSchema>;

export type McpElicitationContent = Record<string, string | number | boolean | string[]>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Explicit per-field secret masking and placeholder overrides for Orvlet's own `secretRequest` cards. */
export interface SecretRequestFieldPresentation {
  secret: boolean;
  placeholder?: string;
}

/** Builds the form sent to the approval UI; throws McpElicitationSchemaError when unsupported. */
export function buildMcpElicitationForm(input: {
  serverName: string;
  message: unknown;
  requestedSchema: unknown;
  source?: "mcp" | "agent";
  presentation?: "askUserQuestion" | "secretRequest";
  signInUrl?: string;
  delivery?: "reference" | "file";
  secretFieldOverrides?: Readonly<Record<string, SecretRequestFieldPresentation>>;
  expiresAt?: number;
}): McpElicitationForm {
  if (typeof input.message !== "string")
    throw new McpElicitationSchemaError("the message must be text");
  const message = displayText(input.message, true);
  let fields = parseMcpElicitationSchema(input.requestedSchema);
  const isSecretRequest = input.presentation === "secretRequest";
  if (isSecretRequest && input.secretFieldOverrides) {
    fields = fields.map((field) => {
      const override = Object.hasOwn(input.secretFieldOverrides!, field.name)
        ? input.secretFieldOverrides![field.name]
        : undefined;
      if (!override) return field;
      const { sensitive: _ignored, ...rest } = field;
      const placeholder =
        override.placeholder !== undefined ? displayText(override.placeholder) : undefined;
      if (field.kind === "text") {
        return {
          ...rest,
          ...(override.secret ? { sensitive: true } : {}),
          ...(placeholder ? { placeholder } : {}),
        };
      }
      return {
        ...rest,
        ...(override.secret ? { sensitive: true } : {}),
      };
    });
  }
  const canonicalSignInUrl =
    isSecretRequest && input.signInUrl !== undefined
      ? parseSecretRequestUrl(input.signInUrl)?.href
      : undefined;
  if (isSecretRequest && input.signInUrl !== undefined && !canonicalSignInUrl) {
    throw new McpElicitationSchemaError(
      "signInUrl must use https:// or an http:// loopback address without credentials",
    );
  }
  return {
    serverName: displayText(input.serverName).slice(0, MCP_ELICITATION_MAX_NAME_CHARS),
    message:
      message.length > MCP_ELICITATION_MAX_MESSAGE_CHARS
        ? `${message.slice(0, MCP_ELICITATION_MAX_MESSAGE_CHARS - 1)}…`
        : message,
    fields,
    ...(input.source ? { source: input.source } : {}),
    ...((input.source === "agent" || isSecretRequest) && input.presentation ? { presentation: input.presentation } : {}),
    ...(canonicalSignInUrl ? { signInUrl: canonicalSignInUrl } : {}),
    ...(isSecretRequest && input.delivery ? { delivery: input.delivery } : {}),
    ...(input.expiresAt !== undefined ? { expiresAt: Math.floor(input.expiresAt) } : {}),
  };
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;

function isValidDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
}

function isValidUri(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol.length > 1;
  } catch {
    return false;
  }
}

function isValidDateTime(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/u.test(value) && !Number.isNaN(Date.parse(value));
}

/** The error of one field value, or undefined when valid. `undefined` value means "not provided". */
export function validateMcpElicitationFieldValue(
  field: McpElicitationField,
  value: unknown,
): string | undefined {
  if (value === undefined || (field.kind === "text" && value === "")) {
    return field.required ? "Required" : undefined;
  }
  switch (field.kind) {
    case "text": {
      if (typeof value !== "string") return "Must be text";
      if (value.length > MCP_ELICITATION_MAX_STRING_VALUE_CHARS) return "Too long";
      if (field.minLength !== undefined && value.length < field.minLength) {
        return `At least ${field.minLength} characters`;
      }
      if (field.maxLength !== undefined && value.length > field.maxLength) {
        return `At most ${field.maxLength} characters`;
      }
      if (field.format === "email" && !EMAIL_PATTERN.test(value)) return "Must be an email address";
      if (field.format === "uri" && !isValidUri(value)) return "Must be a URL";
      if (field.format === "date" && !isValidDate(value)) return "Must be a date (YYYY-MM-DD)";
      if (field.format === "date-time" && !isValidDateTime(value)) return "Must be a date and time";
      return undefined;
    }
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) return "Must be a number";
      if (field.integer && !Number.isInteger(value)) return "Must be a whole number";
      if (field.minimum !== undefined && value < field.minimum) return `At least ${field.minimum}`;
      if (field.maximum !== undefined && value > field.maximum) return `At most ${field.maximum}`;
      return undefined;
    }
    case "boolean":
      return typeof value === "boolean" ? undefined : "Must be true or false";
    case "choice":
      return typeof value === "string" && field.options.some((option) => option.value === value)
        ? undefined
        : "Choose one of the options";
    case "multiChoice": {
      if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string"))
        return "Choose from the options";
      if (value.some((entry) => !field.options.some((option) => option.value === entry))) {
        return "Choose from the options";
      }
      if (new Set(value).size !== value.length) return "Each option can be chosen once";
      if (field.required && value.length === 0) return "Required";
      if (field.minItems !== undefined && value.length < field.minItems)
        return `Choose at least ${field.minItems}`;
      if (field.maxItems !== undefined && value.length > field.maxItems)
        return `Choose at most ${field.maxItems}`;
      return undefined;
    }
  }
}

export type McpElicitationValidation =
  | { ok: true; content: McpElicitationContent }
  | { ok: false; errors: Record<string, string> };

/**
 * Validates an accepted answer. Only schema properties are kept; an unknown property is an error
 * (the form never sends one), so a client cannot smuggle extra keys to the server.
 */
export function validateMcpElicitationContent(
  fields: readonly McpElicitationField[],
  content: unknown,
): McpElicitationValidation {
  if (!isRecord(content)) return { ok: false, errors: { "": "The answer must be an object" } };
  const errors: Record<string, string> = {};
  const known = new Set(fields.map((field) => field.name));
  for (const key of Object.keys(content)) {
    if (!known.has(key)) errors[key] = "Not part of the form";
  }
  const accepted: McpElicitationContent = {};
  for (const field of fields) {
    const value = Object.hasOwn(content, field.name) ? content[field.name] : undefined;
    const error = validateMcpElicitationFieldValue(field, value);
    if (error) {
      errors[field.name] = error;
      continue;
    }
    if (value === undefined || (field.kind === "text" && value === "")) continue;
    accepted[field.name] = value as McpElicitationContent[string];
  }
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, content: accepted };
}

/** Initial form values: each field's default, else empty (checkbox false, no choice). */
export function initialMcpElicitationValues(
  fields: readonly McpElicitationField[],
): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.default !== undefined) values[field.name] = field.default;
    else if (field.kind === "boolean") values[field.name] = false;
    else if (field.kind === "multiChoice") values[field.name] = [];
  }
  return values;
}
