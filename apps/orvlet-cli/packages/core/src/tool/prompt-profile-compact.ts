// Hand-sized Compact contracts and the schema-noise drop for the compact prompt profile
// (specs/provider-neutral-models.md, "Prompt size"). Split from prompt-profile-tools.ts so
// both files stay under the lint line limit.
import { ACCOUNT_READ_TOOL_NAME, ACCOUNT_WRITE_TOOL_NAME } from "@orvlet/contracts";

/**
 * Schema keys Compact drops: the handlers validate every call themselves, so these limits
 * only restate that validation to the model. Names, types, enums, required fields and
 * patterns stay.
 */
const COMPACT_SCHEMA_NOISE_KEYS: ReadonlySet<string> = new Set([
  "$schema",
  "default",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minItems",
  "maxItems",
  "multipleOf",
]);

export function dropCompactSchemaNoise(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(dropCompactSchemaNoise);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !COMPACT_SCHEMA_NOISE_KEYS.has(key))
      .map(([key, entry]) => [key, dropCompactSchemaNoise(entry)]),
  );
}

/** Every `description` inside a schema dropped; names, types, enums and required fields stay. */
export function dropSchemaDescriptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(dropSchemaDescriptions);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "description")
      .map(([key, entry]) => [key, dropSchemaDescriptions(entry)]),
  );
}

/**
 * A specialised family's advertised schema in a whole-tool-set step, hand-sized the Compact
 * way (specs/provider-neutral-models.md, "Prompt size"): derived from the generated schema, so
 * fields cannot drift; the handler's runtime schema still enforces descriptions' limits.
 */
export function handSizedSpecialisedSchema(schema: unknown): unknown {
  return dropSchemaDescriptions(dropCompactSchemaNoise(schema));
}

/**
 * Tools the user turned on are kept in Compact: Computer Use, Browser Use, the Apple connectors and
 * every connected MCP or plugin server. Compact must never hide a capability the user enabled.
 */
export function isCompactIntegrationTool(name: string): boolean {
  return (
    name.startsWith("mcp__") ||
    // Tools an open MCP App registered for the agent (specs/mcp-apps.md, row 1621).
    name.startsWith("mcpapp__") ||
    name.startsWith("computer_use_") ||
    // Extension tools the user enabled (specs/extensions.md).
    name.startsWith("ext__") ||
    // Registered only while the user has allowed phone control for this chat (row 1706).
    name === "PhoneControl" ||
    // Registered only for connected accounts explicitly enabled in this project.
    name === ACCOUNT_READ_TOOL_NAME ||
    name === ACCOUNT_WRITE_TOOL_NAME ||
    // Registered only when a connected MCP server offers resources (specs/mcp-resources.md).
    name === "ListMcpResources" ||
    name === "ReadMcpResource"
  );
}

export const COMPACT_EDIT_DESCRIPTION =
  "Exact string replacement in a file. Read the file first in this conversation. `old_string` must match exactly (indentation included) and be unique; strip Read's line-number prefix before matching.";

export const COMPACT_WRITE_DESCRIPTION =
  "Writes a file, overwriting if it exists. For a new file or a full replacement of one you have Read; overwriting an unread file fails. Use Edit for partial changes.";

export const COMPACT_WEB_FETCH_DESCRIPTION =
  "Fetches a URL as markdown and answers `prompt` against it with a small fast model. Fails on authenticated/private URLs (use an authenticated MCP tool or `gh`). Cross-host redirects are returned, not followed; call again with the redirect URL.";

export const COMPACT_CANVAS_DESCRIPTION =
  "Opens or lists the project's canvases (.orvdoc.json documents edited with the user in the side pane). Create one with Write, then Canvas action \"open\" with its project-relative path; \"list\" finds existing ones. Read-only.";

export const COMPACT_CHART_DESCRIPTION =
  "Draws a bar, line or pie chart from 1-50 labelled numbers and saves it as an SVG in the workspace (default charts/<title>.svg). Asks like Edit.";

export const COMPACT_IMAGE_SEARCH_DESCRIPTION =
  "Find images on the web; returns a title, the page and the image URL per result. The URLs are outside links; do not claim to have inspected the pixels.";

export const COMPACT_WHITEBOARD_DESCRIPTION =
  "Edits the whiteboard beside the chat. action \"list\": the project's boards; \"read\": one board's shapes and ids; \"apply\": atomic operations {op:\"addShape\",shape}, {op:\"updateShape\",id,changes}, {op:\"removeShape\",id}, {op:\"clearShapes\"} (one invalid operation rejects all). Every shape takes id and x,y (1280x800 board space). Per kind: rect/ellipse/diamond/frame also width,height,stroke,strokeWidth; line/arrow also x2,y2,stroke,strokeWidth; text also size,fill,text; note also width,height,stroke,strokeWidth,fill,text. Optional: dash, opacity, sloppiness, arrowType, arrowhead. Pen strokes are never changed.";

/** One flattened shape object; the handler still validates the per-kind fields. */
const COMPACT_WHITEBOARD_SHAPE_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string" },
    kind: { type: "string", enum: ["rect", "ellipse", "diamond", "frame", "line", "arrow", "text", "note"] },
    x: { type: "number" },
    y: { type: "number" },
    width: { type: "number" },
    height: { type: "number" },
    x2: { type: "number" },
    y2: { type: "number" },
    stroke: { type: "string", pattern: "^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$" },
    strokeWidth: { type: "number" },
    fill: { type: "string", pattern: "^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$" },
    dash: { type: "string", enum: ["solid", "dashed", "dotted"] },
    opacity: { type: "number" },
    sloppiness: { type: "number", enum: [0, 1, 2] },
    arrowType: { type: "string", enum: ["straight", "elbow", "curve"] },
    arrowhead: { type: "string", enum: ["none", "arrow"] },
    size: { type: "number" },
    text: { type: "string" },
  },
  required: ["id", "kind", "x", "y"],
  additionalProperties: false,
} as const;

export const COMPACT_WHITEBOARD_INPUT_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["list", "read", "apply"] },
    board: { type: "string", description: "Required for read and apply" },
    operations: {
      type: "array",
      description: "Required for apply",
      items: {
        oneOf: [
          { type: "object", properties: { op: { type: "string", const: "addShape" }, shape: COMPACT_WHITEBOARD_SHAPE_SCHEMA }, required: ["op", "shape"], additionalProperties: false },
          { type: "object", properties: { op: { type: "string", const: "updateShape" }, id: { type: "string" }, changes: { type: "object", description: "Shape fields to set" } }, required: ["op", "id", "changes"], additionalProperties: false },
          { type: "object", properties: { op: { type: "string", const: "removeShape" }, id: { type: "string" } }, required: ["op", "id"], additionalProperties: false },
          { type: "object", properties: { op: { type: "string", const: "clearShapes" } }, required: ["op"], additionalProperties: false },
        ],
      },
    },
  },
  additionalProperties: false,
} as const;
