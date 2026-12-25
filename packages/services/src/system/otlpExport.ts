// Host side of the optional OTLP/HTTP export (row 3129; specs/task-run-trace-export.md, "Optional
// OTLP HTTP export"). Endpoints are saved locally, header values live in the Host credential store,
// and every request happens only when the user saves a Test or chooses Send diagnostics now. There
// is no background export, no retry and no redirect following.
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { hostname as osHostname } from "node:os";
import {
  DEFAULT_OTLP_EXPORT_SETTINGS,
  OTLP_EXPORT_REQUEST_TIMEOUT_MS,
  buildEmptyOtlpExportBody,
  buildOtlpDiagnosticsMetrics,
  buildOtlpDiagnosticsTrace,
  normalizeOtlpEndpointUrl,
  otlpExportCredentialKey,
  otlpExportSettingsUpdateSchema,
  parseOtlpExportSettingsText,
  serializeOtlpExportSettings,
  type OtlpExportEndpoint,
  type OtlpExportEndpointUpdate,
  type OtlpExportEndpointView,
  type OtlpExportResult,
  type OtlpExportSettings,
  type OtlpExportSettingsUpdate,
  type OtlpExportSettingsView,
  type OtlpExportTestResult,
} from "@orvlet/shared/otlp-export";
import { appUsageSnapshotSchema } from "@orvlet/shared";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";

export interface OtlpExportCredentialStore {
  load(key: string): Promise<string | null>;
  /** The stored text without resolving an `op://` reference; presence checks use it when present. */
  loadStored?(key: string): Promise<string | null>;
  save(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface OtlpExportAccessOptions {
  credentialStore: OtlpExportCredentialStore;
  settingsPath: string;
  /** Test seams only. Production uses the Host process's fetch and the real clock. */
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  now?: () => Date;
  generateEndpointId?: () => string;
  randomIdBytes?: (length: number) => Uint8Array;
  /** Test seams: this machine's host name, and the settings-file writer used for rollback tests. */
  hostName?: string;
  writeSettingsFile?: (path: string, text: string) => Promise<void>;
}

export interface OtlpExportAccess {
  view(): Promise<OtlpExportSettingsView>;
  save(update: OtlpExportSettingsUpdate): Promise<OtlpExportSettingsView>;
  test(endpointId: string): Promise<OtlpExportTestResult>;
  exportDiagnostics(rawUsage: unknown): Promise<OtlpExportResult>;
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const seen = new Set<unknown>();
    const parts: string[] = [];
    let current: unknown = error;
    while (current instanceof Error && !seen.has(current)) {
      seen.add(current);
      parts.push(current.message);
      current = current.cause;
    }
    return parts.join(": ");
  }
  return String(error);
}

function normalizeHeaderNames(update: OtlpExportEndpointUpdate): string[] {
  const names = update.headers.map((header) => header.name.trim());
  const seen = new Set<string>();
  for (const name of names) {
    const key = name.toLowerCase();
    if (seen.has(key)) throw new Error(`The header ${name} appears more than once.`);
    seen.add(key);
  }
  return names;
}

async function readSettings(
  settingsPath: string,
): Promise<{ settings: OtlpExportSettings; missing: boolean }> {
  let text: string;
  try {
    text = await readFile(settingsPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { settings: DEFAULT_OTLP_EXPORT_SETTINGS, missing: true };
    }
    throw new Error(`The OTLP export settings file could not be read: ${errorMessage(error)}`);
  }
  const parsed = parseOtlpExportSettingsText(text);
  if (!parsed.ok) {
    throw new Error(`${parsed.error} Fix or remove ${settingsPath}, then try again.`);
  }
  // The file is not trusted: revalidate every URL before any stored header is attached to it.
  for (const endpoint of parsed.settings.endpoints) {
    const normalized = normalizeOtlpEndpointUrl(endpoint.url, endpoint.signal);
    if (!normalized.ok || normalized.url !== endpoint.url) {
      throw new Error(
        `The OTLP export settings file has an invalid endpoint. Fix or remove ${settingsPath}, then try again.`,
      );
    }
  }
  return { settings: parsed.settings, missing: false };
}

export function createOtlpExportAccess(options: OtlpExportAccessOptions): OtlpExportAccess {
  const credentials = options.credentialStore;
  const request = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? OTLP_EXPORT_REQUEST_TIMEOUT_MS;
  const now = options.now ?? (() => new Date());
  const generateEndpointId = options.generateEndpointId ?? randomUUID;
  const randomIdBytes =
    options.randomIdBytes ?? ((length: number) => new Uint8Array(randomBytes(length)));
  const hostName = options.hostName ?? osHostname();
  const writeSettingsFile = options.writeSettingsFile ?? atomicWritePrivateTextFile;
  const redaction = { hostName };

  const headerValue = async (
    endpoint: OtlpExportEndpoint,
    name: string,
  ): Promise<string | null> => {
    try {
      return await credentials.load(otlpExportCredentialKey(endpoint.id, name, endpoint.url));
    } catch {
      return null;
    }
  };

  const storedHeaderValue = async (
    endpoint: OtlpExportEndpoint,
    name: string,
  ): Promise<string | null> => {
    try {
      const key = otlpExportCredentialKey(endpoint.id, name, endpoint.url);
      return credentials.loadStored
        ? await credentials.loadStored(key)
        : await credentials.load(key);
    } catch {
      return null;
    }
  };

  const headerSaved = async (endpoint: OtlpExportEndpoint, name: string): Promise<boolean> =>
    (await storedHeaderValue(endpoint, name)) !== null;

  const headersFor = async (
    endpoint: OtlpExportEndpoint,
  ): Promise<{ headers: Record<string, string>; missing: string[] }> => {
    const headers: Record<string, string> = {};
    const missing: string[] = [];
    for (const name of endpoint.headers) {
      const value = await headerValue(endpoint, name);
      if (value === null) missing.push(name);
      else headers[name] = value;
    }
    return { headers, missing };
  };

  const send = async (
    url: string,
    body: string,
    headers: Record<string, string>,
  ): Promise<void> => {
    let response: Response;
    try {
      response = await request(url, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json", ...headers },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const message = errorMessage(error);
      if (/redirect/iu.test(message)) {
        throw new Error("The receiver answered with a redirect; redirects are refused.");
      }
      throw new Error(`The receiver could not be reached: ${message}`);
    }
    // Never read or log a receiver's response body.
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) throw new Error(`The receiver answered ${response.status}.`);
  };

  const viewFrom = async (settings: OtlpExportSettings): Promise<OtlpExportSettingsView> => {
    const endpoints: OtlpExportEndpointView[] = [];
    for (const endpoint of settings.endpoints) {
      endpoints.push({
        id: endpoint.id,
        signal: endpoint.signal,
        url: endpoint.url,
        headers: await Promise.all(
          endpoint.headers.map(async (name) => ({
            name,
            hasValue: await headerSaved(endpoint, name),
          })),
        ),
      });
    }
    return { enabled: settings.enabled, endpoints, settingsPath: options.settingsPath };
  };

  const view = async (): Promise<OtlpExportSettingsView> =>
    viewFrom((await readSettings(options.settingsPath)).settings);

  const storedValue = async (key: string): Promise<string | null> =>
    credentials.loadStored ? credentials.loadStored(key) : credentials.load(key);

  const save = async (rawUpdate: OtlpExportSettingsUpdate): Promise<OtlpExportSettingsView> =>
    // One lock covers the settings file and the credential-store changes it implies, and a failed
    // settings write restores every touched header value.
    withFileLock(options.settingsPath, async () => {
      const update = otlpExportSettingsUpdateSchema.parse(rawUpdate);
      const loaded = await readSettings(options.settingsPath);
      const current = new Map(loaded.settings.endpoints.map((endpoint) => [endpoint.id, endpoint]));
      const usedIds = new Set<string>();
      const usedKeys = new Set<string>();
      const endpoints: OtlpExportEndpoint[] = [];

      for (const draft of update.endpoints) {
        const normalized = normalizeOtlpEndpointUrl(draft.url, draft.signal);
        if (!normalized.ok) throw new Error(normalized.problem);
        const id = draft.id && current.has(draft.id) ? draft.id : generateEndpointId();
        if (!/^[A-Za-z0-9-]{8,64}$/u.test(id)) {
          throw new Error("Could not create an endpoint id.");
        }
        if (usedIds.has(id)) throw new Error("The same endpoint was saved twice.");
        usedIds.add(id);
        if (usedKeys.has(`${draft.signal}\u0000${normalized.url}`)) {
          throw new Error("The same signal endpoint was saved twice.");
        }
        usedKeys.add(`${draft.signal}\u0000${normalized.url}`);
        const headerNames = normalizeHeaderNames(draft);
        endpoints.push({ id, signal: draft.signal, url: normalized.url, headers: headerNames });
      }

      // Validate every header has a value before changing the credential store. Values are never
      // written to the settings file.
      for (let index = 0; index < update.endpoints.length; index += 1) {
        const draft = update.endpoints[index]!;
        const endpoint = endpoints[index]!;
        for (const header of draft.headers) {
          const name = header.name.trim();
          const value = header.value;
          if (value === null || value === "") {
            throw new Error(`Enter a value for the header ${name}, or remove the header.`);
          }
          if (value === undefined) {
            // A saved value stays as it is when the user did not type a replacement.
            if (!(await headerSaved(endpoint, name))) {
              throw new Error(`Enter a value for the header ${name}.`);
            }
            continue;
          }
          if (!value.trim()) throw new Error(`Enter a value for the header ${name}.`);
        }
      }

      // Collect the final state of every credential key this update touches.
      const changes = new Map<string, string | null>();
      for (let index = 0; index < update.endpoints.length; index += 1) {
        const draft = update.endpoints[index]!;
        const endpoint = endpoints[index]!;
        for (const header of draft.headers) {
          const name = header.name.trim();
          if (header.value === undefined) continue;
          const key = otlpExportCredentialKey(endpoint.id, name, endpoint.url);
          changes.set(
            key,
            header.value === null || header.value.trim() === "" ? null : header.value,
          );
        }
      }

      // Remove header values that belonged to endpoints, hosts or headers the user removed.
      for (const old of loaded.settings.endpoints) {
        const next = endpoints.find((endpoint) => endpoint.id === old.id);
        const sameOrigin = next ? new URL(next.url).origin === new URL(old.url).origin : false;
        for (const name of old.headers) {
          if (
            !next ||
            !sameOrigin ||
            !next.headers.some((candidate) => candidate.toLowerCase() === name.toLowerCase())
          ) {
            changes.set(otlpExportCredentialKey(old.id, name, old.url), null);
          }
        }
      }

      const previous = new Map<string, string | null>();
      for (const key of changes.keys()) previous.set(key, await storedValue(key));

      try {
        for (const [key, value] of changes) {
          if (value === null) await credentials.delete(key);
          else await credentials.save(key, value);
        }
        const settings: OtlpExportSettings = {
          version: 1,
          enabled: update.enabled,
          endpoints,
        };
        await writeSettingsFile(options.settingsPath, serializeOtlpExportSettings(settings));
      } catch (error) {
        const restoreFailures: string[] = [];
        for (const [key, value] of previous) {
          try {
            if (value === null) await credentials.delete(key);
            else await credentials.save(key, value);
          } catch (restoreError) {
            restoreFailures.push(errorMessage(restoreError));
          }
        }
        if (restoreFailures.length > 0) {
          throw new Error(
            `${errorMessage(error)} The previous header values could not all be restored: ${restoreFailures.join("; ")}`,
          );
        }
        throw error;
      }
      return viewFrom({
        version: 1,
        enabled: update.enabled,
        endpoints,
      });
    });

  const test = async (endpointId: string): Promise<OtlpExportTestResult> => {
    const { settings } = await readSettings(options.settingsPath);
    if (!settings.enabled) {
      return { status: "error", problem: "Turn on OTLP export before testing a receiver." };
    }
    const endpoint = settings.endpoints.find((candidate) => candidate.id === endpointId);
    if (!endpoint) return { status: "error", problem: "Save the endpoint before testing it." };
    const { headers, missing } = await headersFor(endpoint);
    if (missing.length > 0) {
      return { status: "error", problem: `No saved value for the header ${missing.join(", ")}.` };
    }
    try {
      await send(endpoint.url, buildEmptyOtlpExportBody(endpoint.signal), headers);
      return { status: "ok", signal: endpoint.signal };
    } catch (error) {
      return { status: "error", problem: errorMessage(error) };
    }
  };

  const exportDiagnostics = async (rawUsage: unknown): Promise<OtlpExportResult> => {
    const usage = appUsageSnapshotSchema.parse(rawUsage);
    if (usage.range !== "30d") {
      throw new Error("OTLP diagnostics export uses the aggregate 30-day usage range only.");
    }
    const { settings } = await readSettings(options.settingsPath);
    if (!settings.enabled) throw new Error("Turn on OTLP export before sending diagnostics.");
    if (settings.endpoints.length === 0) throw new Error("Add a receiver endpoint first.");
    const at = now();
    const trace = buildOtlpDiagnosticsTrace(
      usage,
      {
        traceId: hex(randomIdBytes(16)),
        spanId: hex(randomIdBytes(8)),
      },
      at,
      redaction,
    );
    const metrics = buildOtlpDiagnosticsMetrics(usage, at, redaction);
    const results: OtlpExportResult["endpoints"] = [];
    for (const endpoint of settings.endpoints) {
      const { headers, missing } = await headersFor(endpoint);
      if (missing.length > 0) {
        results.push({
          endpointId: endpoint.id,
          signal: endpoint.signal,
          ok: false,
          problem: `No saved value for the header ${missing.join(", ")}.`,
        });
        continue;
      }
      try {
        await send(endpoint.url, endpoint.signal === "traces" ? trace.body : metrics.body, headers);
        results.push({ endpointId: endpoint.id, signal: endpoint.signal, ok: true });
      } catch (error) {
        results.push({
          endpointId: endpoint.id,
          signal: endpoint.signal,
          ok: false,
          problem: errorMessage(error),
        });
      }
    }
    return {
      ok: results.every((result) => result.ok),
      endpoints: results,
      spanCount: trace.spanCount,
      metricCount: metrics.metricCount,
    };
  };

  return { view, save, test, exportDiagnostics };
}
