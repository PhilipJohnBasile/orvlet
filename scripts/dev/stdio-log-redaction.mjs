const PRIVATE_FIELDS = /^(?:requestAuth|api[_-]?key|authorization|proxy-authorization|credentials|password|token|secret)$/i;

/** Diagnostic records never retain runtime credentials or arbitrary provider header values. */
export function redactStdioMessage(value) {
  if (Array.isArray(value)) return value.map(redactStdioMessage);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
    key,
    PRIVATE_FIELDS.test(key) || /headers$/i.test(key)
      ? "[redacted]"
      : redactStdioMessage(entry),
  ]));
}

export function redactStdioLine(raw) {
  try {
    const message = redactStdioMessage(JSON.parse(raw));
    return { raw: JSON.stringify(message), message, parseError: null };
  } catch {
    // Malformed protocol lines and stderr may contain unstructured credential values.
    return { raw: "[unstructured output omitted]", message: null, parseError: "Unstructured output" };
  }
}
