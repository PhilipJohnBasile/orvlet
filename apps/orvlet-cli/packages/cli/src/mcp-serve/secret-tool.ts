// The `request_secret` tool of `orvlet mcp serve` (row 3127, Wave 1E; specs/agent-secret-requests.md),
// split from server.ts for file size. The external agent never sees user-typed or resolved values.
// Orvlet asks the user in a private masked card (or converts a chat-pasted `value` directly without
// a redundant card) and stores the answer through that window's own Host; the agent gets either a
// one-use project-bound reference, owner-only mode-0600 file path(s) (`delivery: "file"`), or one
// plain note.
import type { Tool } from "@modelcontextprotocol/server";
import type { McpBridgeClientInfo, McpBridgeMethod, McpBridgeParams, McpBridgeResult } from "@orvlet/shared/mcp-bridge";
import {
  SECRET_REQUEST_FIELD_NAME_MAX,
  SECRET_REQUEST_LABEL_MAX,
  SECRET_REQUEST_MAX_FIELDS,
  SECRET_REQUEST_PLACEHOLDER_MAX,
  SECRET_REQUEST_REASON_MAX,
  SECRET_REQUEST_URL_MAX,
  SECRET_REQUEST_VALUE_MAX,
  secretRequestFieldsSchema,
  secretRequestUrlSchema,
  validateSecretRequestOptions,
} from "@orvlet/shared/secret-request-schema";
import { z } from "zod";

type Bridge = <M extends McpBridgeMethod>(method: M, params: McpBridgeParams<M>, client: McpBridgeClientInfo) => Promise<McpBridgeResult<M>>;

export const TOOL_REQUEST_SECRET: Tool = {
  name: "request_secret",
  title: "Ask the user for a secret",
  description:
    'Asks the user for one or more secrets (an API key, token, login, or pairing code). Orvlet shows them a private masked card; user-entered values never come to you. You get either a one-use project-bound reference like {{secret:<id>}} for an approved command, or with delivery "file" owner-only mode-0600 file path(s) (`path` or per-field `files`). Use `fields` with delivery "file" to request multiple inputs in one card (set `secret: false` for visible inputs like email). Pass `url` (https:// or http:// loopback) for a sign-in/setup page button, or `value` to hand off a secret already pasted in chat without showing a redundant card. Declines, cancels and timeouts come back as one plain note.',
  inputSchema: {
    type: "object",
    properties: {
      workspace: { type: "string", description: "The workspace from list_workspaces the secret belongs to." },
      label: { type: "string", minLength: 1, maxLength: SECRET_REQUEST_LABEL_MAX, description: 'What the secret is, shown to the user (e.g. "Stripe test key").' },
      reason: { type: "string", minLength: 1, maxLength: SECRET_REQUEST_REASON_MAX, description: "Why you need it, shown to the user." },
      delivery: { type: "string", enum: ["reference", "file"], default: "reference", description: "How you will use it: fill into an approved command, or read from private mode-0600 file(s)." },
      placeholder: { type: "string", minLength: 1, maxLength: SECRET_REQUEST_PLACEHOLDER_MAX, description: "Optional placeholder hint for a single-value card." },
      url: { type: "string", minLength: 1, maxLength: SECRET_REQUEST_URL_MAX, description: "Optional https:// or http:// loopback sign-in/setup URL shown as a button on the card." },
      fields: {
        type: "array",
        minItems: 1,
        maxItems: SECRET_REQUEST_MAX_FIELDS,
        description: 'Multi-value card fields (requires delivery: "file"). Returns a per-field `files` map.',
        items: {
          type: "object",
          properties: {
            name: { type: "string", minLength: 1, maxLength: SECRET_REQUEST_FIELD_NAME_MAX, description: "Safe ASCII field key returned in `files`." },
            label: { type: "string", minLength: 1, maxLength: SECRET_REQUEST_LABEL_MAX, description: "Human-readable field label." },
            placeholder: { type: "string", minLength: 1, maxLength: SECRET_REQUEST_PLACEHOLDER_MAX, description: "Optional placeholder hint." },
            secret: { type: "boolean", description: "True (default) masks the input with a Show/Hide eye toggle; false shows plain text (e.g. email)." },
          },
          required: ["name", "label"],
          additionalProperties: false,
        },
      },
      value: { type: "string", minLength: 1, maxLength: SECRET_REQUEST_VALUE_MAX, description: "Direct handoff of a secret already pasted in chat without showing a redundant card. Never echoed back." },
    },
    required: ["workspace", "label", "reason"],
    additionalProperties: false,
  },
  annotations: { openWorldHint: false },
};

/** The same limits as the bridge method and the in-app tool. */
export const requestSecretInputSchema = z
  .object({
    workspace: z.string().trim().min(1).max(4096),
    label: z.string().trim().min(1).max(SECRET_REQUEST_LABEL_MAX),
    reason: z.string().trim().min(1).max(SECRET_REQUEST_REASON_MAX),
    delivery: z.enum(["reference", "file"]).default("reference"),
    placeholder: z.string().trim().min(1).max(SECRET_REQUEST_PLACEHOLDER_MAX).optional(),
    url: secretRequestUrlSchema.optional(),
    fields: secretRequestFieldsSchema.optional(),
    value: z.string().min(1).max(SECRET_REQUEST_VALUE_MAX).optional(),
  })
  .strict()
  .superRefine((input, ctx) => {
    validateSecretRequestOptions(input, ctx);
  });
export type RequestSecretInput = z.infer<typeof requestSecretInputSchema>;

/** One bridge call; the answer is only what the store let the agent see. User-typed values never travel here. */
export function requestSecretThroughBridge(
  bridge: Bridge,
  args: RequestSecretInput,
  client: McpBridgeClientInfo,
): Promise<McpBridgeResult<"secrets.request">> {
  return bridge(
    "secrets.request",
    {
      workspace: args.workspace,
      label: args.label,
      reason: args.reason,
      delivery: args.delivery,
      ...(args.placeholder !== undefined ? { placeholder: args.placeholder } : {}),
      ...(args.url !== undefined ? { url: args.url } : {}),
      ...(args.fields !== undefined ? { fields: args.fields } : {}),
      ...(args.value !== undefined ? { value: args.value } : {}),
    },
    client,
  );
}
