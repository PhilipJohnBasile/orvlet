// Connected OpenCode server usage and rate-limit snapshot parsing (specs/external-agents.md, WS-2F).
// Pure schema and parser only; never performs I/O or fabricates usage windows.
import { z } from "zod";

export const openCodeServerUsageLimitWindowSchema = z.object({
  id: z.string().min(1).max(128),
  label: z.string().min(1).max(200),
  usedPercent: z.number().min(0).max(100),
  resetsAt: z.string().max(64).optional(),
  scope: z.string().max(128).optional(),
});
export type OpenCodeServerUsageLimitWindow = z.infer<typeof openCodeServerUsageLimitWindowSchema>;

export const openCodeServerUsageLimitsSchema = z.object({
  available: z.boolean(),
  reason: z.enum(["unauthenticated", "unsupported", "probe_failed"]).optional(),
  checkedAt: z.string().max(64),
  windows: z.array(openCodeServerUsageLimitWindowSchema).max(64),
  usageUrl: z.string().max(2048).optional(),
});
export type OpenCodeServerUsageLimits = z.infer<typeof openCodeServerUsageLimitsSchema>;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function clampPercent(value: number): number {
  const clamped = Math.max(0, Math.min(100, value));
  return Math.round(clamped * 10) / 10;
}

function parsePercent(record: Record<string, unknown>): number | undefined {
  for (const key of ["usedPercent", "used_percent", "percent", "percentage"]) {
    const raw = record[key];
    if (typeof raw === "number" && Number.isFinite(raw)) {
      return clampPercent(raw);
    }
  }
  const utilization = record.utilization;
  if (typeof utilization === "number" && Number.isFinite(utilization)) {
    return clampPercent(utilization <= 1 ? utilization * 100 : utilization);
  }
  const used = typeof record.used === "number" && Number.isFinite(record.used) ? record.used : undefined;
  const limit = typeof record.limit === "number" && Number.isFinite(record.limit) ? record.limit : undefined;
  if (used !== undefined && limit !== undefined && limit > 0) {
    return clampPercent((used / limit) * 100);
  }
  return undefined;
}

function parseResetTimestamp(record: Record<string, unknown>): string | undefined {
  for (const key of ["resetsAt", "resetAt", "resets_at", "reset_at"]) {
    const raw = record[key];
    if (typeof raw === "string" && raw.trim()) {
      const parsed = Date.parse(raw.trim());
      if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
    } else if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      const ms = raw < 10_000_000_000 ? raw * 1000 : raw;
      return new Date(ms).toISOString();
    }
  }
  return undefined;
}

function safeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function parseWindow(
  id: string,
  defaultLabel: string,
  raw: unknown,
  defaultScope?: string,
): OpenCodeServerUsageLimitWindow | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const usedPercent = parsePercent(record);
  if (usedPercent === undefined) return undefined;
  const label =
    typeof record.label === "string" && record.label.trim()
      ? record.label.trim().slice(0, 200)
      : typeof record.name === "string" && record.name.trim()
        ? record.name.trim().slice(0, 200)
        : defaultLabel;
  const resetsAt = parseResetTimestamp(record);
  const scope =
    typeof record.scope === "string" && record.scope.trim()
      ? record.scope.trim().slice(0, 128)
      : defaultScope;
  return {
    id: id.slice(0, 128),
    label,
    usedPercent,
    ...(resetsAt ? { resetsAt } : {}),
    ...(scope ? { scope } : {}),
  };
}

/**
 * Parses `/api/experimental/usage/limits` payloads (Go rolling/weekly/monthly meters,
 * Console budgets, and validated usageURL). Returns `undefined` if the payload is not a
 * recognized usage-limits structure.
 */
export function parseOpenCodeUsageLimitsResponse(
  raw: unknown,
  options: { checkedAt: string; consoleProviders?: readonly string[] },
): OpenCodeServerUsageLimits | undefined {
  const outer = asRecord(raw);
  if (!outer) return undefined;
  if ("data" in outer && outer.data === null) {
    return {
      available: false,
      reason: "unauthenticated",
      checkedAt: options.checkedAt,
      windows: [],
    };
  }
  const payload = "data" in outer ? asRecord(outer.data) : outer;
  if (!payload) return undefined;

  const hasKnownShape =
    "rolling" in payload ||
    "weekly" in payload ||
    "monthly" in payload ||
    "budgets" in payload ||
    "windows" in payload ||
    "usageURL" in payload ||
    "usageUrl" in payload;
  if (!hasKnownShape) return undefined;

  const windows: OpenCodeServerUsageLimitWindow[] = [];
  const push = (window: OpenCodeServerUsageLimitWindow | undefined) => {
    if (window && windows.length < 64) windows.push(window);
  };

  push(parseWindow("rolling", "Rolling window", payload.rolling, "go"));
  push(parseWindow("weekly", "Weekly limit", payload.weekly, "go"));
  push(parseWindow("monthly", "Monthly limit", payload.monthly, "go"));

  if (Array.isArray(payload.windows)) {
    payload.windows.forEach((entry, index) => {
      const rec = asRecord(entry);
      const id = typeof rec?.id === "string" && rec.id.trim() ? rec.id.trim() : `window-${index + 1}`;
      push(parseWindow(id, id, entry));
    });
  }

  const budgets = payload.budgets;
  const fallbackScope = options.consoleProviders?.length ? options.consoleProviders.join(",") : "console";
  if (Array.isArray(budgets)) {
    budgets.forEach((entry, index) => {
      const rec = asRecord(entry);
      const id =
        typeof rec?.id === "string" && rec.id.trim()
          ? `budget:${rec.id.trim()}`
          : `budget:${index + 1}`;
      const label =
        typeof rec?.label === "string" && rec.label.trim()
          ? rec.label.trim()
          : typeof rec?.name === "string" && rec.name.trim()
            ? rec.name.trim()
            : `Budget ${index + 1}`;
      push(parseWindow(id, label, entry, fallbackScope));
    });
  } else {
    const budgetMap = asRecord(budgets);
    if (budgetMap) {
      for (const [key, entry] of Object.entries(budgetMap)) {
        push(parseWindow(`budget:${key}`, key, entry, fallbackScope));
      }
    }
  }

  const usageUrl = safeHttpUrl(payload.usageURL ?? payload.usageUrl);
  return {
    available: windows.length > 0 || Boolean(usageUrl),
    checkedAt: options.checkedAt,
    windows,
    ...(usageUrl ? { usageUrl } : {}),
  };
}
