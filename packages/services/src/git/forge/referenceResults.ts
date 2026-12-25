import { z } from "zod";
import type { ForgeReferenceRequest, ForgeReferenceSuggestion } from "@orvlet/shared";

const users = z.array(z.object({ login: z.string().optional(), username: z.string().optional(), name: z.string().nullish() })).max(20);
const issues = z.array(z.object({ number: z.number().int().positive().optional(), iid: z.number().int().positive().optional(), title: z.string() })).max(20);

/** Pure bounded response projection shared by the existing Host forge transport owners. */
export function mapReferenceResults(raw: unknown, { sigil, query }: ForgeReferenceRequest): ForgeReferenceSuggestion[] {
  if (sigil === "@") {
    return users.parse(raw).flatMap((user) => {
      const login = user.username ?? user.login;
      return login && login.toLowerCase().includes(query.toLowerCase())
        ? [{ token: `@${login}`, label: user.name ? `${login} · ${user.name}`.slice(0, 512) : login }] : [];
    }).slice(0, 10);
  }
  const exact = /^[1-9][0-9]*$/u.test(query);
  return issues.parse(exact ? [raw] : raw).flatMap((issue) => {
    const number = issue.iid ?? issue.number;
    return number && (String(number).startsWith(query) || issue.title.toLowerCase().includes(query.toLowerCase()))
      ? [{ token: `${sigil}${number}`, label: `${sigil}${number} ${issue.title}`.slice(0, 512) }] : [];
  }).slice(0, 10);
}
