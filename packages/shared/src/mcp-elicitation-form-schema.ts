import { looksLikeSecretName } from "./server-env-policy.js";
import {
  displayMcpElicitationText as displayText,
  MCP_ELICITATION_MAX_NAME_CHARS,
  MCP_ELICITATION_MAX_TEXT_CHARS,
  McpElicitationSchemaError,
} from "./mcp-elicitation-common.js";
import type { McpElicitationField } from "./mcp-elicitation.js";

export const MCP_ELICITATION_MAX_FIELDS = 50;
export const MCP_ELICITATION_MAX_OPTIONS = 100;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new McpElicitationSchemaError(`${label} must be a string`);
  if (value.length > MCP_ELICITATION_MAX_TEXT_CHARS) {
    throw new McpElicitationSchemaError(
      `${label} is longer than ${MCP_ELICITATION_MAX_TEXT_CHARS} characters`,
    );
  }
  return value;
}

function nonNegativeInt(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new McpElicitationSchemaError(`${label} must be a non-negative integer`);
  }
  return value;
}

function finiteNumber(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new McpElicitationSchemaError(`${label} must be a number`);
  }
  return value;
}

function readOptions(
  name: string,
  values: unknown,
  labels: unknown,
  titled: unknown,
): Array<{ value: string; label: string }> | undefined {
  let options: Array<{ value: string; label: string }> | undefined;
  if (values !== undefined) {
    if (!Array.isArray(values) || values.some((value) => typeof value !== "string")) {
      throw new McpElicitationSchemaError(`"${name}" enum values must be strings`);
    }
    const names = labels === undefined ? undefined : labels;
    if (
      names !== undefined &&
      (!Array.isArray(names) ||
        names.length !== values.length ||
        names.some((label) => typeof label !== "string"))
    ) {
      throw new McpElicitationSchemaError(`"${name}" enumNames must be strings matching enum`);
    }
    options = (values as string[]).map((value, index) => ({
      value,
      label: displayText((names as string[] | undefined)?.[index] ?? value),
    }));
  } else if (titled !== undefined) {
    if (!Array.isArray(titled))
      throw new McpElicitationSchemaError(`"${name}" choices must be a list`);
    options = titled.map((entry) => {
      if (!isRecord(entry) || typeof entry.const !== "string") {
        throw new McpElicitationSchemaError(`"${name}" choices must have a string const`);
      }
      const title = entry.title === undefined ? entry.const : entry.title;
      if (typeof title !== "string")
        throw new McpElicitationSchemaError(`"${name}" choice titles must be strings`);
      return { value: entry.const, label: displayText(title) };
    });
  }
  if (!options) return undefined;
  if (options.length === 0 || options.length > MCP_ELICITATION_MAX_OPTIONS) {
    throw new McpElicitationSchemaError(
      `"${name}" must offer 1 to ${MCP_ELICITATION_MAX_OPTIONS} choices`,
    );
  }
  for (const option of options) {
    if (
      option.value.length > MCP_ELICITATION_MAX_TEXT_CHARS ||
      option.label.length > MCP_ELICITATION_MAX_TEXT_CHARS
    ) {
      throw new McpElicitationSchemaError(
        `"${name}" has a choice longer than ${MCP_ELICITATION_MAX_TEXT_CHARS} characters`,
      );
    }
  }
  if (new Set(options.map((option) => option.value)).size !== options.length) {
    throw new McpElicitationSchemaError(`"${name}" has duplicate choices`);
  }
  return options;
}

function parseField(name: string, raw: unknown, required: boolean): McpElicitationField {
  if (!isRecord(raw)) throw new McpElicitationSchemaError(`"${name}" must be an object`);
  const rawTitle = boundedText(raw.title, `"${name}" title`) ?? name;
  const title = displayText(rawTitle);
  const rawDescription = boundedText(raw.description, `"${name}" description`);
  const description = rawDescription === undefined ? undefined : displayText(rawDescription);
  const sensitive = looksLikeSecretName(name) || looksLikeSecretName(rawTitle);
  const base = {
    name,
    title,
    required,
    ...(description ? { description } : {}),
    ...(sensitive ? { sensitive: true } : {}),
  };
  const type = raw.type;
  if (type === "string") {
    const options = readOptions(name, raw.enum, raw.enumNames, raw.oneOf);
    if (options) {
      const fallback = raw.default;
      if (
        fallback !== undefined &&
        (typeof fallback !== "string" || !options.some((option) => option.value === fallback))
      ) {
        throw new McpElicitationSchemaError(`"${name}" default is not one of its choices`);
      }
      return {
        ...base,
        kind: "choice",
        options,
        ...(typeof fallback === "string" ? { default: fallback } : {}),
      };
    }
    const format = raw.format;
    if (
      format !== undefined &&
      format !== "email" &&
      format !== "uri" &&
      format !== "date" &&
      format !== "date-time"
    ) {
      throw new McpElicitationSchemaError(`"${name}" has an unsupported format`);
    }
    const fallback = raw.default;
    if (fallback !== undefined && typeof fallback !== "string") {
      throw new McpElicitationSchemaError(`"${name}" default must be a string`);
    }
    const minLength = nonNegativeInt(raw.minLength, `"${name}" minLength`);
    const maxLength = nonNegativeInt(raw.maxLength, `"${name}" maxLength`);
    return {
      ...base,
      kind: "text",
      ...(format ? { format } : {}),
      ...(minLength !== undefined ? { minLength } : {}),
      ...(maxLength !== undefined ? { maxLength } : {}),
      ...(typeof fallback === "string" ? { default: fallback } : {}),
    };
  }
  if (type === "number" || type === "integer") {
    const minimum = finiteNumber(raw.minimum, `"${name}" minimum`);
    const maximum = finiteNumber(raw.maximum, `"${name}" maximum`);
    const fallback = finiteNumber(raw.default, `"${name}" default`);
    return {
      ...base,
      kind: "number",
      integer: type === "integer",
      ...(minimum !== undefined ? { minimum } : {}),
      ...(maximum !== undefined ? { maximum } : {}),
      ...(fallback !== undefined ? { default: fallback } : {}),
    };
  }
  if (type === "boolean") {
    if (raw.default !== undefined && typeof raw.default !== "boolean") {
      throw new McpElicitationSchemaError(`"${name}" default must be true or false`);
    }
    return {
      ...base,
      kind: "boolean",
      ...(typeof raw.default === "boolean" ? { default: raw.default } : {}),
    };
  }
  if (type === "array") {
    const items = raw.items;
    if (!isRecord(items)) throw new McpElicitationSchemaError(`"${name}" items must be an object`);
    if (items.enum !== undefined && items.type !== undefined && items.type !== "string") {
      throw new McpElicitationSchemaError(`"${name}" items must be strings`);
    }
    const options = readOptions(name, items.enum, items.enumNames, items.anyOf ?? items.oneOf);
    if (!options) throw new McpElicitationSchemaError(`"${name}" must list its choices`);
    const fallback = raw.default;
    if (
      fallback !== undefined &&
      (!Array.isArray(fallback) ||
        fallback.some(
          (value) => typeof value !== "string" || !options.some((option) => option.value === value),
        ))
    ) {
      throw new McpElicitationSchemaError(`"${name}" default is not a list of its choices`);
    }
    const minItems = nonNegativeInt(raw.minItems, `"${name}" minItems`);
    const maxItems = nonNegativeInt(raw.maxItems, `"${name}" maxItems`);
    return {
      ...base,
      kind: "multiChoice",
      options,
      ...(minItems !== undefined ? { minItems } : {}),
      ...(maxItems !== undefined ? { maxItems } : {}),
      ...(Array.isArray(fallback) ? { default: fallback as string[] } : {}),
    };
  }
  throw new McpElicitationSchemaError(`"${name}" has an unsupported type`);
}

/** Parses `requestedSchema`; throws McpElicitationSchemaError for anything Orvlet cannot render. */
export function parseMcpElicitationSchema(requestedSchema: unknown): McpElicitationField[] {
  if (!isRecord(requestedSchema) || requestedSchema.type !== "object") {
    throw new McpElicitationSchemaError("the schema must be an object schema");
  }
  const properties = requestedSchema.properties ?? {};
  if (!isRecord(properties)) throw new McpElicitationSchemaError("properties must be an object");
  const names = Object.keys(properties);
  if (names.length > MCP_ELICITATION_MAX_FIELDS) {
    throw new McpElicitationSchemaError(`more than ${MCP_ELICITATION_MAX_FIELDS} properties`);
  }
  const requiredList = requestedSchema.required ?? [];
  if (!Array.isArray(requiredList) || requiredList.some((entry) => typeof entry !== "string")) {
    throw new McpElicitationSchemaError("required must be a list of property names");
  }
  const required = new Set(requiredList as string[]);
  for (const name of required) {
    if (!names.includes(name))
      throw new McpElicitationSchemaError(`required property "${name}" is not defined`);
  }
  return names.map((name) => {
    if (name.length === 0 || name.length > MCP_ELICITATION_MAX_NAME_CHARS) {
      throw new McpElicitationSchemaError(
        `property names must be 1 to ${MCP_ELICITATION_MAX_NAME_CHARS} characters`,
      );
    }
    return parseField(name, properties[name], required.has(name));
  });
}
