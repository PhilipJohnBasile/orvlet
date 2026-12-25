import { z } from "zod";

// Preserve the CLI's established UUID spelling contract without adding version/variant limits.
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/u;
const UTC_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?Z$/u;

export function contractUuid(): z.ZodString {
  return z.string().superRefine((value, context) => {
    if (!UUID.test(value)) context.addIssue({ code: "invalid_format", format: "uuid", message: "Invalid uuid" });
  }).meta({ format: "uuid" });
}

/** Existing CLI UTC timestamps allow minutes or seconds, and require a valid calendar date. */
export function contractUtcDateTime(): z.ZodString {
  return z.string().superRefine((value, context) => {
    const match = UTC_DATE_TIME.exec(value);
    if (match) {
      const year = Number(match[1]);
      const month = Number(match[2]);
      const day = Number(match[3]);
      const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
      const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
      if (month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1]!) return;
    }
    context.addIssue({ code: "invalid_format", format: "datetime", message: "Invalid datetime" });
  }).meta({ format: "date-time" });
}
