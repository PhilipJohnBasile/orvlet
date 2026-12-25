export function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function formatPropertyPath(base: string, key: string): string {
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(key)) return `${base}.${key}`;
  return `${base}[${JSON.stringify(key)}]`;
}

export function resolveLocalRef(root: Record<string, unknown>, ref: string): unknown {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return undefined;
  const segments = ref
    .slice(2)
    .split("/")
    .map((segment) => segment.replace(/~1/gu, "/").replace(/~0/gu, "~"));
  let current: unknown = root;
  for (const segment of segments) {
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return undefined;
      current = current[index];
    } else if (isPlainJsonObject(current) && Object.prototype.hasOwnProperty.call(current, segment)) {
      current = current[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

const VALID_SCHEMA_TYPES = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "object",
  "array",
  "null",
]);

export const MAX_SCHEMA_DEPTH = 64;

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Validates that `node` is a usable JSON Schema Draft 7 / 2020-12 definition. */
export function validateSchemaNode(
  node: unknown,
  root: Record<string, unknown>,
  path: string,
  depth = 0,
): string | null {
  if (depth > MAX_SCHEMA_DEPTH) return `${path}: schema nesting exceeds maximum depth (${MAX_SCHEMA_DEPTH}).`;
  if (typeof node === "boolean") return null;
  if (!isPlainJsonObject(node)) return `${path}: schema must be an object or boolean.`;

  if (node.$ref !== undefined) {
    if (typeof node.$ref !== "string" || !node.$ref.startsWith("#")) {
      return `${path}.$ref: only local JSON Pointer references starting with "#" are supported.`;
    }
    const resolved = resolveLocalRef(root, node.$ref);
    if (resolved === undefined || (typeof resolved !== "boolean" && !isPlainJsonObject(resolved))) {
      return `${path}.$ref: target "${node.$ref}" could not be resolved in schema.`;
    }
  }

  if (node.type !== undefined) {
    if (typeof node.type === "string") {
      if (!VALID_SCHEMA_TYPES.has(node.type)) return `${path}.type: unsupported type "${node.type}".`;
    } else if (Array.isArray(node.type) && node.type.length > 0) {
      for (const entry of node.type) {
        if (typeof entry !== "string" || !VALID_SCHEMA_TYPES.has(entry)) {
          return `${path}.type: unsupported type entry ${JSON.stringify(entry)}.`;
        }
      }
    } else {
      return `${path}.type: must be a JSON Schema type name or non-empty array of type names.`;
    }
  }

  if (node.properties !== undefined) {
    if (!isPlainJsonObject(node.properties)) return `${path}.properties: must be an object.`;
    for (const [key, sub] of Object.entries(node.properties)) {
      const problem = validateSchemaNode(sub, root, formatPropertyPath(`${path}.properties`, key), depth + 1);
      if (problem) return problem;
    }
  }

  if (node.required !== undefined) {
    if (!Array.isArray(node.required) || node.required.some((entry) => typeof entry !== "string")) {
      return `${path}.required: must be an array of property names.`;
    }
  }

  for (const key of ["additionalProperties", "unevaluatedProperties", "additionalItems"] as const) {
    if (node[key] !== undefined) {
      const problem = validateSchemaNode(node[key], root, `${path}.${key}`, depth + 1);
      if (problem) return problem;
    }
  }

  if (node.items !== undefined) {
    if (Array.isArray(node.items)) {
      for (let i = 0; i < node.items.length; i += 1) {
        const problem = validateSchemaNode(node.items[i], root, `${path}.items[${i}]`, depth + 1);
        if (problem) return problem;
      }
    } else {
      const problem = validateSchemaNode(node.items, root, `${path}.items`, depth + 1);
      if (problem) return problem;
    }
  }

  if (node.prefixItems !== undefined) {
    if (!Array.isArray(node.prefixItems)) return `${path}.prefixItems: must be an array of schemas.`;
    for (let i = 0; i < node.prefixItems.length; i += 1) {
      const problem = validateSchemaNode(node.prefixItems[i], root, `${path}.prefixItems[${i}]`, depth + 1);
      if (problem) return problem;
    }
  }

  for (const key of ["contains", "not", "if", "then", "else", "propertyNames"] as const) {
    if (node[key] !== undefined) {
      const problem = validateSchemaNode(node[key], root, `${path}.${key}`, depth + 1);
      if (problem) return problem;
    }
  }

  for (const key of ["oneOf", "anyOf", "allOf"] as const) {
    if (node[key] !== undefined) {
      if (!Array.isArray(node[key]) || node[key].length === 0) {
        return `${path}.${key}: must be a non-empty array of schemas.`;
      }
      for (let i = 0; i < node[key].length; i += 1) {
        const problem = validateSchemaNode(node[key][i], root, `${path}.${key}[${i}]`, depth + 1);
        if (problem) return problem;
      }
    }
  }

  if (node.enum !== undefined && (!Array.isArray(node.enum) || node.enum.length === 0)) {
    return `${path}.enum: must be a non-empty array.`;
  }

  if (node.pattern !== undefined) {
    if (typeof node.pattern !== "string") return `${path}.pattern: must be a string.`;
    try {
      new RegExp(node.pattern);
    } catch (error) {
      return `${path}.pattern: invalid regular expression (${error instanceof Error ? error.message : String(error)}).`;
    }
  }

  for (const key of ["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"] as const) {
    if (node[key] !== undefined && !isNonNegativeInteger(node[key])) {
      return `${path}.${key}: must be a non-negative integer.`;
    }
  }

  for (const key of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"] as const) {
    if (node[key] !== undefined && !isFiniteNumber(node[key])) {
      return `${path}.${key}: must be a finite number.`;
    }
  }

  if (node.multipleOf !== undefined && (!isFiniteNumber(node.multipleOf) || node.multipleOf <= 0)) {
    return `${path}.multipleOf: must be a positive finite number.`;
  }

  if (node.uniqueItems !== undefined && typeof node.uniqueItems !== "boolean") {
    return `${path}.uniqueItems: must be a boolean.`;
  }

  for (const defsKey of ["$defs", "definitions"] as const) {
    if (node[defsKey] !== undefined) {
      if (!isPlainJsonObject(node[defsKey])) return `${path}.${defsKey}: must be an object.`;
      for (const [key, sub] of Object.entries(node[defsKey])) {
        const problem = validateSchemaNode(sub, root, formatPropertyPath(`${path}.${defsKey}`, key), depth + 1);
        if (problem) return problem;
      }
    }
  }

  return null;
}
