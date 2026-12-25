import { z } from "zod";
import {
  displayMcpElicitationText,
  MCP_ELICITATION_MAX_MESSAGE_CHARS,
  MCP_ELICITATION_MAX_NAME_CHARS,
  McpElicitationSchemaError,
} from "./mcp-elicitation-common.js";

export const MCP_ELICITATION_MAX_URL_CHARS = 2_048;
export const MCP_ELICITATION_MAX_ID_CHARS = 256;

/** The ephemeral approval UI payload for an MCP server's out-of-band URL request. */
export const mcpElicitationUrlSchema = z
  .object({
    serverName: z.string().min(1).max(MCP_ELICITATION_MAX_NAME_CHARS),
    message: z.string().max(MCP_ELICITATION_MAX_MESSAGE_CHARS),
    url: z
      .string()
      .min(1)
      .max(MCP_ELICITATION_MAX_URL_CHARS)
      .refine((value) => parseHttpsUrl(value) !== undefined),
    /** Who asks: an MCP server (default) or an external ACP agent. */
    source: z.enum(["mcp", "agent"]).optional(),
    recovery: z.literal("awaiting-reissue").optional(),
    /** When the tool call that asked ends (epoch ms); the request shows the time left. */
    expiresAt: z.number().int().positive().optional(),
  })
  .strict();
export type McpElicitationUrl = z.infer<typeof mcpElicitationUrlSchema>;

function parseHttpsUrl(value: string): URL | undefined {
  if (
    value.length === 0 ||
    value.length > MCP_ELICITATION_MAX_URL_CHARS ||
    value.trim() !== value ||
    /[\p{Cc}\p{Cf}]/u.test(value)
  ) {
    return undefined;
  }
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password)
      return undefined;
    return url;
  } catch {
    return undefined;
  }
}

/** Builds the bounded, display-safe payload; the opaque ID is validated, not exposed to the UI. */
export function buildMcpElicitationUrl(input: {
  serverName: string;
  message: unknown;
  url: unknown;
  elicitationId: unknown;
  source?: "mcp" | "agent";
  expiresAt?: number;
}): McpElicitationUrl {
  if (typeof input.message !== "string")
    throw new McpElicitationSchemaError("the message must be text");
  if (
    typeof input.elicitationId !== "string" ||
    input.elicitationId.length === 0 ||
    input.elicitationId.length > MCP_ELICITATION_MAX_ID_CHARS
  ) {
    throw new McpElicitationSchemaError(
      `elicitationId must be 1 to ${MCP_ELICITATION_MAX_ID_CHARS} characters`,
    );
  }
  if (typeof input.url !== "string")
    throw new McpElicitationSchemaError("url must be an absolute HTTPS URL");
  const parsedUrl = parseHttpsUrl(input.url);
  if (!parsedUrl)
    throw new McpElicitationSchemaError(
      "url must be an absolute HTTPS URL without credentials and at most 2048 characters",
    );
  const message = displayMcpElicitationText(input.message, true);
  const payload: McpElicitationUrl = {
    serverName: displayMcpElicitationText(input.serverName).slice(
      0,
      MCP_ELICITATION_MAX_NAME_CHARS,
    ),
    message:
      message.length > MCP_ELICITATION_MAX_MESSAGE_CHARS
        ? `${message.slice(0, MCP_ELICITATION_MAX_MESSAGE_CHARS - 1)}…`
        : message,
    // Show and open the same canonical WHATWG URL. The raw server string never reaches the UI.
    url: parsedUrl.href,
    ...(input.source ? { source: input.source } : {}),
    ...(input.expiresAt !== undefined ? { expiresAt: Math.floor(input.expiresAt) } : {}),
  };
  return mcpElicitationUrlSchema.parse(payload);
}
