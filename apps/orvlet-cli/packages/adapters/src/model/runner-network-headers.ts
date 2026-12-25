const HEADER_REDACTION_VALUE = "[redacted]";

export function sanitizeModelNetworkHeaders(value: unknown): Record<string, string> {
  const headers = normalizeModelNetworkHeaders(value);
  const sanitized: Record<string, string> = {};
  for (const name of Object.keys(headers)) {
    const normalizedName = name.toLowerCase();
    // Users may authenticate with any custom header name. Keep names/counts, never values.
    sanitized[normalizedName] = HEADER_REDACTION_VALUE;
  }
  return sanitized;
}

export function normalizeModelNetworkHeaders(value: unknown): Record<string, string> {
  if (!value) {
    return {};
  }

  const forEach = (value as { forEach?: unknown }).forEach;
  if (typeof forEach === "function") {
    const headers: Record<string, string> = {};
    forEach.call(value, (headerValue: unknown, name: unknown) => {
      if (typeof name === "string") {
        headers[name] = headerValueToString(headerValue);
      }
    });
    return headers;
  }

  if (Array.isArray(value)) {
    const headers: Record<string, string> = {};
    for (const item of value) {
      if (!Array.isArray(item) || item.length < 2 || typeof item[0] !== "string") {
        continue;
      }
      headers[item[0]] = headerValueToString(item[1]);
    }
    return headers;
  }

  if (typeof value !== "object") {
    return {};
  }

  const headers: Record<string, string> = {};
  for (const [name, headerValue] of Object.entries(value as Record<string, unknown>)) {
    headers[name] = headerValueToString(headerValue);
  }
  return headers;
}

function headerValueToString(value: unknown): string {
  if (Array.isArray(value)) {
    return value.map(headerValueToString).join(", ");
  }
  return value === undefined || value === null ? "" : String(value);
}
