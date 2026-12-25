// Form state of an MCP server's form (specs/mcp-elicitation.md). Values are kept as entered
// (numbers and dates as text) and converted to the schema's types only for validation and submit.
import {
  initialMcpElicitationValues,
  validateMcpElicitationContent,
  type McpElicitationContent,
  type McpElicitationField,
} from "@orvlet/shared/mcp-elicitation";

export type McpElicitationFormValues = Record<string, string | boolean | string[]>;

/** Initial values: defaults as entered text, checkboxes off, no choices. */
export function initialMcpElicitationFormValues(
  fields: readonly McpElicitationField[],
): McpElicitationFormValues {
  const defaults = initialMcpElicitationValues(fields);
  const values: McpElicitationFormValues = {};
  for (const field of fields) {
    const value = defaults[field.name];
    if (field.kind === "number") values[field.name] = typeof value === "number" ? String(value) : "";
    else if (field.kind === "boolean") values[field.name] = value === true;
    else if (field.kind === "multiChoice") values[field.name] = Array.isArray(value) ? (value as string[]) : [];
    else if (field.kind === "text" && field.format === "date-time" && typeof value === "string") {
      values[field.name] = toLocalDateTimeInput(value);
    } else values[field.name] = typeof value === "string" ? value : "";
  }
  return values;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** An RFC 3339 time as the `datetime-local` input value (local time), or "" when unreadable. */
function toLocalDateTimeInput(value: string): string {
  const time = new Date(value);
  if (Number.isNaN(time.getTime())) return "";
  return `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}T${pad(time.getHours())}:${pad(time.getMinutes())}`;
}

/** Converts entered values to the schema's types; empty optional fields are left out. */
export function mcpElicitationFormContent(
  fields: readonly McpElicitationField[],
  values: McpElicitationFormValues,
): Record<string, unknown> {
  const content: Record<string, unknown> = {};
  for (const field of fields) {
    const value = values[field.name];
    switch (field.kind) {
      case "number": {
        const text = typeof value === "string" ? value.trim() : "";
        if (text === "") continue;
        content[field.name] = Number(text);
        break;
      }
      case "boolean":
        content[field.name] = value === true;
        break;
      case "multiChoice":
        if (Array.isArray(value) && (value.length > 0 || field.required)) content[field.name] = value;
        break;
      case "choice":
        if (typeof value === "string" && value !== "") content[field.name] = value;
        break;
      case "text": {
        if (typeof value !== "string" || value === "") continue;
        if (field.format === "date-time") {
          const time = new Date(value);
          content[field.name] = Number.isNaN(time.getTime()) ? value : time.toISOString();
        } else content[field.name] = value;
        break;
      }
    }
  }
  return content;
}

export type McpElicitationFormCheck =
  | { valid: true; content: McpElicitationContent; errors: Record<string, never> }
  | { valid: false; errors: Record<string, string> };

export function checkMcpElicitationForm(
  fields: readonly McpElicitationField[],
  values: McpElicitationFormValues,
): McpElicitationFormCheck {
  const result = validateMcpElicitationContent(fields, mcpElicitationFormContent(fields, values));
  return result.ok ? { valid: true, content: result.content, errors: {} } : { valid: false, errors: result.errors };
}

/** The HTML input type of a text or number field. */
export function mcpElicitationInputType(field: McpElicitationField): string {
  if (field.kind === "number") return "number";
  if (field.kind !== "text") return "text";
  switch (field.format) {
    case "email":
      return "email";
    case "uri":
      return "url";
    case "date":
      return "date";
    case "date-time":
      return "datetime-local";
    default:
      return "text";
  }
}
