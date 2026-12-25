/** `key=value, key=value` tool settings (numbers and true/false are typed); a sentence when one is malformed. */
export function parseModelOptions(text: string): Record<string, string | number | boolean> | string {
  const out: Record<string, string | number | boolean> = {};
  const parts = text.split(",").map((part) => part.trim()).filter(Boolean);
  if (parts.length > 8) return "Give at most 8 model options.";
  for (const part of parts) {
    const match = /^([A-Za-z][A-Za-z0-9]{0,31})\s*=\s*(.{1,80})$/u.exec(part);
    if (!match) return `Model option "${part.slice(0, 40)}" must look like name=value.`;
    const key = match[1] as string;
    const raw = (match[2] as string).trim();
    out[key] = raw === "true" ? true : raw === "false" ? false : /^-?\d+(\.\d+)?$/u.test(raw) ? Number(raw) : raw;
  }
  return out;
}
