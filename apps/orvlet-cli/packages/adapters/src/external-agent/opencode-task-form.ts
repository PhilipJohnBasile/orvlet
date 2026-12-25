import { z } from "zod";
/** Only fields whose semantics are representable by the existing form contract are accepted. */
export function openCodeQuestionForm(line: "1" | "2", raw: unknown): { message: string; schema: unknown; answer(content: Record<string, unknown>): unknown } {
  const properties: Record<string, unknown> = Object.create(null); const required: string[] = [];
  if (line === "1") {
    const questions = z.array(z.object({ question: z.string(), header: z.string(), options: z.array(z.object({ label: z.string(), description: z.string() })), multiple: z.boolean().optional(), custom: z.boolean().optional() })).min(1).max(20).parse(raw);
    questions.forEach((q, i) => {
      const choices = q.options.map(o => o.label);
      if (q.multiple && q.custom !== false) throw new Error("Custom multiselect questions are unsupported.");
      properties[`q${i}`] = { title: q.header, description: [q.question, ...q.options.map(o => `${o.label}: ${o.description}`)].join("\n"), ...(q.multiple ? { type: "array", items: { type: "string", enum: choices } } : q.custom === false ? { type: "string", enum: choices } : { type: "string" }) };
      required.push(`q${i}`);
    });
    return { message: questions.map(q => q.question).join("\n"), schema: { type: "object", properties, required }, answer: content => ({ answers: questions.map((_, i) => Array.isArray(content[`q${i}`]) ? content[`q${i}`] : [content[`q${i}`]]) }) };
  }
  const form = z.object({ title: z.string(), fields: z.array(z.object({ key: z.string(), type: z.enum(["string", "number", "integer", "boolean", "multiselect"]), title: z.string().optional(), description: z.string().optional(), required: z.boolean().optional(), hidden: z.boolean().optional(), when: z.unknown().optional(), pattern: z.unknown().optional(), format: z.enum(["email", "uri", "date", "date-time"]).optional(), options: z.array(z.object({ value: z.string(), label: z.string() })).optional(), custom: z.boolean().optional(), minLength: z.number().optional(), maxLength: z.number().optional(), minimum: z.number().optional(), maximum: z.number().optional(), minItems: z.number().optional(), maxItems: z.number().optional() })).min(1).max(20) }).parse(raw);
  for (const f of form.fields) {
    if (f.hidden || f.when || f.pattern || f.key === "__proto__" || Object.hasOwn(properties, f.key) || (f.options && f.custom)) throw new Error("Conditional, hidden, pattern or custom-choice form fields are unsupported.");
    const { key, type, options, custom: _custom, hidden: _hidden, when: _when, pattern: _pattern, required: isRequired, ...constraints } = f;
    properties[key] = { ...constraints, ...(type === "multiselect" ? { type: "array", items: { type: "string", enum: options?.map(o => o.value) ?? [] } } : { type, ...(options ? { enum: options.map(o => o.value) } : {}) }) };
    if (isRequired) required.push(key);
  }
  return { message: form.title, schema: { type: "object", properties, required }, answer: content => ({ answer: content }) };
}
