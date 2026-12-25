import {
  formatPropertyPath,
  isPlainJsonObject,
  MAX_SCHEMA_DEPTH,
  resolveLocalRef,
  validateSchemaNode,
} from "./run-output-schema-check.js";

export { isPlainJsonObject, validateSchemaNode };

export interface OutputValidationError {
  path: string;
  message: string;
}

const MAX_VALIDATION_ERRORS = 25;

export function jsonDeepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a === "number" && typeof b === "number") return a === b;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => jsonDeepEqual(item, b[index]));
  }
  if (isPlainJsonObject(a) && isPlainJsonObject(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && jsonDeepEqual(a[key], b[key]));
  }
  return false;
}

function describeRuntimeType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function matchesSchemaType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "null": return value === null;
    case "boolean": return typeof value === "boolean";
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "array": return Array.isArray(value);
    case "object": return isPlainJsonObject(value);
    default: return false;
  }
}

function pushError(errors: OutputValidationError[], path: string, message: string): void {
  if (errors.length < MAX_VALIDATION_ERRORS) errors.push({ path, message });
}

export function validateValueAgainstSchema(
  value: unknown,
  schema: unknown,
  root: Record<string, unknown>,
  path: string,
  errors: OutputValidationError[],
  depth = 0,
  evaluatedKeys?: Set<string>,
): void {
  if (errors.length >= MAX_VALIDATION_ERRORS) return;
  if (depth > MAX_SCHEMA_DEPTH) {
    pushError(errors, path, `schema validation exceeded maximum depth (${MAX_SCHEMA_DEPTH})`);
    return;
  }
  if (schema === true) return;
  if (schema === false) {
    pushError(errors, path, "value is disallowed by schema");
    return;
  }
  if (!isPlainJsonObject(schema)) return;

  if (typeof schema.$ref === "string") {
    const target = resolveLocalRef(root, schema.$ref);
    if (target === undefined) {
      pushError(errors, path, `unresolved schema reference "${schema.$ref}"`);
      return;
    }
    validateValueAgainstSchema(value, target, root, path, errors, depth + 1, evaluatedKeys);
  }

  if (schema.const !== undefined && !jsonDeepEqual(value, schema.const)) {
    pushError(errors, path, `expected constant ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => jsonDeepEqual(value, entry))) {
    const allowed = schema.enum.map((entry) => JSON.stringify(entry)).join(", ");
    pushError(errors, path, `expected one of ${allowed}, got ${JSON.stringify(value)}`);
  }
  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type) ? (schema.type as string[]) : [schema.type as string];
    if (!allowedTypes.some((entry) => matchesSchemaType(value, entry))) {
      pushError(errors, path, `expected ${allowedTypes.join(" or ")}, got ${describeRuntimeType(value)}`);
      return;
    }
  }

  if (typeof value === "string") {
    const length = Array.from(value).length;
    if (typeof schema.minLength === "number" && length < schema.minLength) {
      pushError(errors, path, `string length ${length} is shorter than minimum ${schema.minLength}`);
    }
    if (typeof schema.maxLength === "number" && length > schema.maxLength) {
      pushError(errors, path, `string length ${length} exceeds maximum ${schema.maxLength}`);
    }
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) {
      pushError(errors, path, `string does not match pattern /${schema.pattern}/`);
    }
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      pushError(errors, path, `value ${value} is less than minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      pushError(errors, path, `value ${value} exceeds maximum ${schema.maximum}`);
    }
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
      pushError(errors, path, `value ${value} must be greater than ${schema.exclusiveMinimum}`);
    }
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
      pushError(errors, path, `value ${value} must be less than ${schema.exclusiveMaximum}`);
    }
    if (typeof schema.multipleOf === "number" && schema.multipleOf > 0) {
      const quotient = value / schema.multipleOf;
      if (Math.abs(quotient - Math.round(quotient)) > 1e-9) {
        pushError(errors, path, `value ${value} is not a multiple of ${schema.multipleOf}`);
      }
    }
  }

  if (Array.isArray(value)) validateArrayKeywords(value, schema, root, path, errors, depth);

  const localEvaluated = evaluatedKeys ?? new Set<string>();
  if (isPlainJsonObject(value)) {
    validateObjectKeywords(value, schema, root, path, errors, depth, localEvaluated);
  }
  validateCombinators(value, schema, root, path, errors, depth, localEvaluated);

  if (isPlainJsonObject(value) && schema.unevaluatedProperties !== undefined) {
    for (const [key, propValue] of Object.entries(value)) {
      if (localEvaluated.has(key)) continue;
      const propPath = formatPropertyPath(path, key);
      if (schema.unevaluatedProperties === false) {
        pushError(errors, propPath, `unexpected property "${key}" is not allowed`);
      } else {
        validateValueAgainstSchema(propValue, schema.unevaluatedProperties, root, propPath, errors, depth + 1);
      }
    }
  }
}

function validateArrayKeywords(
  value: unknown[],
  schema: Record<string, unknown>,
  root: Record<string, unknown>,
  path: string,
  errors: OutputValidationError[],
  depth: number,
): void {
  if (typeof schema.minItems === "number" && value.length < schema.minItems) {
    pushError(errors, path, `array has ${value.length} item(s), minimum is ${schema.minItems}`);
  }
  if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
    pushError(errors, path, `array has ${value.length} item(s), maximum is ${schema.maxItems}`);
  }
  if (schema.uniqueItems === true) {
    for (let i = 0; i < value.length; i += 1) {
      for (let j = i + 1; j < value.length; j += 1) {
        if (jsonDeepEqual(value[i], value[j])) {
          pushError(errors, `${path}[${j}]`, `duplicate item matches item at index ${i}`);
          break;
        }
      }
    }
  }

  let tupleCount = 0;
  if (Array.isArray(schema.prefixItems)) {
    tupleCount = schema.prefixItems.length;
    for (let i = 0; i < Math.min(value.length, tupleCount); i += 1) {
      validateValueAgainstSchema(value[i], schema.prefixItems[i], root, `${path}[${i}]`, errors, depth + 1);
    }
  }
  if (Array.isArray(schema.items)) {
    tupleCount = Math.max(tupleCount, schema.items.length);
    for (let i = 0; i < Math.min(value.length, schema.items.length); i += 1) {
      validateValueAgainstSchema(value[i], schema.items[i], root, `${path}[${i}]`, errors, depth + 1);
    }
    if (schema.additionalItems !== undefined) {
      for (let i = schema.items.length; i < value.length; i += 1) {
        if (schema.additionalItems === false) {
          pushError(errors, `${path}[${i}]`, `extra tuple item at index ${i} is not allowed`);
        } else {
          validateValueAgainstSchema(value[i], schema.additionalItems, root, `${path}[${i}]`, errors, depth + 1);
        }
      }
    }
  } else if (schema.items !== undefined) {
    for (let i = tupleCount; i < value.length; i += 1) {
      if (schema.items === false) {
        pushError(errors, `${path}[${i}]`, `extra item at index ${i} is not allowed`);
      } else {
        validateValueAgainstSchema(value[i], schema.items, root, `${path}[${i}]`, errors, depth + 1);
      }
    }
  }
  if (schema.contains !== undefined) {
    const anyMatch = value.some((item, index) => {
      const probe: OutputValidationError[] = [];
      validateValueAgainstSchema(item, schema.contains, root, `${path}[${index}]`, probe, depth + 1);
      return probe.length === 0;
    });
    if (!anyMatch) pushError(errors, path, "array does not contain any item matching 'contains' schema");
  }
}

function validateObjectKeywords(
  value: Record<string, unknown>,
  schema: Record<string, unknown>,
  root: Record<string, unknown>,
  path: string,
  errors: OutputValidationError[],
  depth: number,
  evaluatedKeys: Set<string>,
): void {
  const keys = Object.keys(value);
  if (typeof schema.minProperties === "number" && keys.length < schema.minProperties) {
    pushError(errors, path, `object has ${keys.length} property(ies), minimum is ${schema.minProperties}`);
  }
  if (typeof schema.maxProperties === "number" && keys.length > schema.maxProperties) {
    pushError(errors, path, `object has ${keys.length} property(ies), maximum is ${schema.maxProperties}`);
  }
  if (Array.isArray(schema.required)) {
    for (const requiredKey of schema.required) {
      if (typeof requiredKey === "string" && !Object.prototype.hasOwnProperty.call(value, requiredKey)) {
        pushError(errors, formatPropertyPath(path, requiredKey), `missing required property "${requiredKey}"`);
      }
    }
  }
  if (schema.propertyNames !== undefined) {
    for (const key of keys) {
      validateValueAgainstSchema(key, schema.propertyNames, root, formatPropertyPath(path, key), errors, depth + 1);
    }
  }
  const properties = isPlainJsonObject(schema.properties) ? schema.properties : undefined;
  for (const [key, propValue] of Object.entries(value)) {
    const propPath = formatPropertyPath(path, key);
    if (properties && Object.prototype.hasOwnProperty.call(properties, key)) {
      evaluatedKeys.add(key);
      validateValueAgainstSchema(propValue, properties[key], root, propPath, errors, depth + 1);
      continue;
    }
    if (schema.additionalProperties === false) {
      pushError(errors, propPath, `unexpected property "${key}" is not allowed`);
    } else if (schema.additionalProperties !== undefined && schema.additionalProperties !== true) {
      evaluatedKeys.add(key);
      validateValueAgainstSchema(propValue, schema.additionalProperties, root, propPath, errors, depth + 1);
    }
  }
}

function validateCombinators(
  value: unknown,
  schema: Record<string, unknown>,
  root: Record<string, unknown>,
  path: string,
  errors: OutputValidationError[],
  depth: number,
  evaluatedKeys: Set<string>,
): void {
  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      validateValueAgainstSchema(value, branch, root, path, errors, depth + 1, evaluatedKeys);
    }
  }
  if (Array.isArray(schema.anyOf)) {
    let matched = false;
    const branchDiagnostics: string[] = [];
    for (const branch of schema.anyOf) {
      const branchErrors: OutputValidationError[] = [];
      const branchKeys = new Set<string>();
      validateValueAgainstSchema(value, branch, root, path, branchErrors, depth + 1, branchKeys);
      if (branchErrors.length === 0) {
        matched = true;
        for (const key of branchKeys) evaluatedKeys.add(key);
      } else if (branchErrors[0]) {
        branchDiagnostics.push(`${branchErrors[0].path}: ${branchErrors[0].message}`);
      }
    }
    if (!matched) {
      const detail = branchDiagnostics.length > 0 ? ` (${branchDiagnostics.slice(0, 3).join("; ")})` : "";
      pushError(errors, path, `value did not match any allowed 'anyOf' schema${detail}`);
    }
  }
  if (Array.isArray(schema.oneOf)) {
    let matchCount = 0;
    const branchDiagnostics: string[] = [];
    for (const branch of schema.oneOf) {
      const branchErrors: OutputValidationError[] = [];
      const branchKeys = new Set<string>();
      validateValueAgainstSchema(value, branch, root, path, branchErrors, depth + 1, branchKeys);
      if (branchErrors.length === 0) {
        matchCount += 1;
        for (const key of branchKeys) evaluatedKeys.add(key);
      } else if (branchErrors[0]) {
        branchDiagnostics.push(`${branchErrors[0].path}: ${branchErrors[0].message}`);
      }
    }
    if (matchCount === 0) {
      const detail = branchDiagnostics.length > 0 ? ` (${branchDiagnostics.slice(0, 3).join("; ")})` : "";
      pushError(errors, path, `value did not match any allowed 'oneOf' schema${detail}`);
    } else if (matchCount > 1) {
      pushError(errors, path, `value matched ${matchCount} 'oneOf' schemas, but must match exactly one`);
    }
  }
  if (schema.not !== undefined) {
    const probe: OutputValidationError[] = [];
    validateValueAgainstSchema(value, schema.not, root, path, probe, depth + 1);
    if (probe.length === 0) pushError(errors, path, "value must not match the 'not' schema");
  }
  if (schema.if !== undefined) {
    const probe: OutputValidationError[] = [];
    validateValueAgainstSchema(value, schema.if, root, path, probe, depth + 1, evaluatedKeys);
    if (probe.length === 0 && schema.then !== undefined) {
      validateValueAgainstSchema(value, schema.then, root, path, errors, depth + 1, evaluatedKeys);
    } else if (probe.length > 0 && schema.else !== undefined) {
      validateValueAgainstSchema(value, schema.else, root, path, errors, depth + 1, evaluatedKeys);
    }
  }
}
