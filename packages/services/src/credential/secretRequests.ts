import { randomBytes } from "node:crypto";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isValidSecretReference } from "@orvlet/shared/secret-providers";
import {
  isValidSecretRequestFieldName,
  parseSecretRequestUrl,
  SECRET_REQUEST_LABEL_MAX,
  SECRET_REQUEST_MAX_FIELDS,
  SECRET_REQUEST_PLACEHOLDER_MAX,
  SECRET_REQUEST_REASON_MAX,
  SECRET_REQUEST_VALUE_MAX,
  type SecretRequestField,
} from "@orvlet/shared/secret-request-schema";
import type { ICredentialService } from "./credential.js";

/**
 * Agent-initiated secret requests (row 3127, Wave 1E; specs/agent-secret-requests.md). The user's
 * answer is kept behind a one-use, project-bound, 24-hour reference (or owner-only mode-0600 files);
 * the model only ever receives the reference, file path(s), or one plain sentence. Entered or resolved
 * values are never returned from `submit` and never appear in any note.
 */

export const SECRET_REQUEST_CREDENTIAL_PREFIX = "reqsec:";
const INDEX_KEY = `${SECRET_REQUEST_CREDENTIAL_PREFIX}index`;
export const SECRET_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
export {
  SECRET_REQUEST_ANSWER_TIMEOUT_MS,
  SECRET_REQUEST_LABEL_MAX,
  SECRET_REQUEST_REASON_MAX,
} from "@orvlet/shared/secret-request-schema";

export interface SecretRequestInput {
  label: string;
  reason: string;
  delivery?: "reference" | "file";
  fields?: readonly SecretRequestField[];
  url?: string;
  placeholder?: string;
  value?: string;
}

export type SecretAnswer =
  | { kind: "value"; value: string }
  | { kind: "reference"; reference: string }
  | { kind: "fields"; values: Record<string, string>; references?: Record<string, string> }
  | { kind: "declined" }
  | { kind: "cancelled" }
  | { kind: "timeout" };

export type SecretRequestResult =
  | { ok: true; delivery: "reference"; reference: string; expiresAt: number }
  | { ok: true; delivery: "file"; path: string; expiresAt: number }
  | { ok: true; delivery: "file"; files: Record<string, string>; expiresAt: number }
  | { ok: false; note: string };

interface StoredRequest {
  /** `workspaceIdentity?.trim() || workspacePath` of the project that asked. */
  projectKey: string;
  expiresAt: number;
  /** Raw entered value (omitted when answered via `secretReference`). */
  value?: string;
  /** Configured secret-provider reference (`op://` or `cmd://`), resolved at consumption time. */
  secretReference?: string;
}
interface IndexEntry {
  id: string;
  expiresAt: number;
  file?: string;
}

export interface SecretRequestService {
  validate(input: SecretRequestInput): string | undefined;
  /** Stores the user's answer and returns what the agent may see. */
  submit(input: SecretRequestInput, answer: SecretAnswer, projectKey: string): Promise<SecretRequestResult>;
  /** The value of a reference for an approved call in `projectKey`: once, in that project, before it expires. */
  resolve(id: string, projectKey: string): Promise<string | undefined>;
  /** Removes a delivered file after the command that needed it. */
  consumeFile(path: string): Promise<void>;
  /** Removes expired references and files. */
  sweep(): Promise<number>;
}

async function writePrivateFileAtomic(filesDir: string, filePath: string, value: string): Promise<void> {
  await mkdir(filesDir, { recursive: true, mode: 0o700 });
  await chmod(filesDir, 0o700);
  const partial = `${filePath}.partial`;
  await rm(partial, { force: true });
  try {
    // Exclusive create (`wx`) never follows a symlink or overwrites an existing file.
    await writeFile(partial, value, { flag: "wx", mode: 0o600 });
    await chmod(partial, 0o600);
    await rename(partial, filePath);
  } catch (error) {
    await rm(partial, { force: true }).catch(() => undefined);
    throw error;
  }
}

export function createSecretRequestService(deps: {
  credentials: Pick<ICredentialService, "load" | "save" | "delete">;
  /** A private folder for delivered files (created 0700). */
  filesDir: string;
  /** Resolves `op://` or `cmd://` answers at consumption time (or file materialization). */
  resolveSecretReference?: (reference: string) => Promise<string | null>;
  now?: () => number;
  /** Reference lifetime; defaults to 24 hours. Tests shorten it. */
  ttlMs?: number;
  randomId?: () => string;
}): SecretRequestService {
  const now = deps.now ?? Date.now;
  const randomId = deps.randomId ?? (() => randomBytes(8).toString("hex"));
  let queue: Promise<unknown> = Promise.resolve();
  const serialize = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run, run);
    queue = next.catch(() => undefined);
    return next;
  };

  const readIndex = async (): Promise<IndexEntry[]> => {
    try {
      const parsed = JSON.parse((await deps.credentials.load(INDEX_KEY)) ?? "[]") as unknown;
      return Array.isArray(parsed)
        ? (parsed as IndexEntry[]).filter((entry) => typeof entry?.id === "string" && typeof entry.expiresAt === "number")
        : [];
    } catch {
      return [];
    }
  };
  const writeIndex = (entries: IndexEntry[]) => deps.credentials.save(INDEX_KEY, JSON.stringify(entries));

  const validate = (input: SecretRequestInput): string | undefined => {
    if (typeof input.label !== "string" || input.label.trim() === "" || input.label.length > SECRET_REQUEST_LABEL_MAX) {
      return `The label must be 1 to ${SECRET_REQUEST_LABEL_MAX} characters.`;
    }
    if (typeof input.reason !== "string" || input.reason.trim() === "" || input.reason.length > SECRET_REQUEST_REASON_MAX) {
      return `The reason must be 1 to ${SECRET_REQUEST_REASON_MAX} characters.`;
    }
    if (input.placeholder !== undefined && (typeof input.placeholder !== "string" || input.placeholder.trim() === "" || input.placeholder.length > SECRET_REQUEST_PLACEHOLDER_MAX)) {
      return `The placeholder must be 1 to ${SECRET_REQUEST_PLACEHOLDER_MAX} characters.`;
    }
    if (input.url !== undefined && (typeof input.url !== "string" || !parseSecretRequestUrl(input.url))) {
      return "The sign-in URL must use https:// or an http:// loopback address without credentials.";
    }
    if (input.fields !== undefined) {
      if ((input.delivery ?? "reference") !== "file") {
        return 'Multi-field secret requests require delivery: "file" and cannot use single-value reference mode.';
      }
      if (!Array.isArray(input.fields) || input.fields.length === 0 || input.fields.length > SECRET_REQUEST_MAX_FIELDS) {
        return `Multi-field secret requests must declare 1 to ${SECRET_REQUEST_MAX_FIELDS} fields.`;
      }
      const seen = new Set<string>();
      for (const field of input.fields) {
        if (!field || typeof field.name !== "string" || !isValidSecretRequestFieldName(field.name)) {
          return "Each secret field name must start with a letter, use only ASCII letters, digits, '_' or '-', and avoid reserved names.";
        }
        if (seen.has(field.name)) {
          return `Duplicate secret request field name "${field.name}".`;
        }
        seen.add(field.name);
        if (typeof field.label !== "string" || field.label.trim() === "" || field.label.length > SECRET_REQUEST_LABEL_MAX) {
          return `Each field label must be 1 to ${SECRET_REQUEST_LABEL_MAX} characters.`;
        }
        if (field.placeholder !== undefined && (typeof field.placeholder !== "string" || field.placeholder.trim() === "" || field.placeholder.length > SECRET_REQUEST_PLACEHOLDER_MAX)) {
          return `Each field placeholder must be 1 to ${SECRET_REQUEST_PLACEHOLDER_MAX} characters.`;
        }
      }
    }
    if (input.value !== undefined) {
      if (input.fields !== undefined) {
        return "Direct value handoff cannot be combined with multi-field requests.";
      }
      if (typeof input.value !== "string" || input.value.length === 0 || input.value.length > SECRET_REQUEST_VALUE_MAX) {
        return "The direct secret value must be non-empty.";
      }
    }
    return undefined;
  };

  const resolveProviderRef = async (reference: string): Promise<string | undefined> => {
    const trimmed = reference.trim();
    if (!isValidSecretReference(trimmed) || !deps.resolveSecretReference) return undefined;
    const resolved = await deps.resolveSecretReference(trimmed).catch(() => null);
    return typeof resolved === "string" && resolved.length > 0 ? resolved : undefined;
  };

  return {
    validate,

    submit(input, answer, projectKey) {
      return serialize(async () => {
        const invalid = validate(input);
        if (invalid) return { ok: false, note: invalid };
        const label = input.label.trim();
        if (answer.kind === "declined") return { ok: false, note: `The user declined to share "${label}".` };
        if (answer.kind === "cancelled") return { ok: false, note: `The request for "${label}" was cancelled before the user answered.` };
        if (answer.kind === "timeout") return { ok: false, note: `The user did not answer the request for "${label}" in time.` };

        const delivery = input.delivery ?? "reference";
        const id = randomId();
        const expiresAt = now() + (deps.ttlMs ?? SECRET_REQUEST_TTL_MS);
        const index = await readIndex();

        // Multi-field file delivery: one mode-0600 file per declared field.
        if (input.fields !== undefined) {
          if (answer.kind !== "fields") {
            return { ok: false, note: `The answer for "${label}" did not match the requested fields.` };
          }
          const valueKeys = Object.keys(answer.values);
          const refKeys = answer.references ? Object.keys(answer.references) : [];
          const declaredNames = new Set(input.fields.map((field) => field.name));
          for (const key of [...valueKeys, ...refKeys]) {
            if (!declaredNames.has(key)) {
              return { ok: false, note: `The answer for "${label}" included an unexpected field.` };
            }
          }
          const resolvedValues: Array<readonly [string, string]> = [];
          for (const field of input.fields) {
            const hasRaw = Object.hasOwn(answer.values, field.name);
            const hasRef = answer.references !== undefined && Object.hasOwn(answer.references, field.name);
            if (hasRaw === hasRef) {
              return { ok: false, note: `The user did not enter a value for "${label}".` };
            }
            if (hasRef) {
              const ref = answer.references![field.name]!.trim();
              if (!isValidSecretReference(ref)) {
                return { ok: false, note: `The secret reference provided for "${label}" is not valid.` };
              }
              const resolved = await resolveProviderRef(ref);
              if (resolved === undefined) {
                return {
                  ok: false,
                  note: `Could not resolve the secret reference for "${label}" from the configured secret provider.`,
                };
              }
              resolvedValues.push([field.name, resolved]);
            } else {
              const raw = answer.values[field.name]!;
              if (raw === "") {
                return { ok: false, note: `The user did not enter a value for "${label}".` };
              }
              resolvedValues.push([field.name, raw]);
            }
          }
          const files: Record<string, string> = {};
          const writtenPaths: string[] = [];
          const newIndexEntries: IndexEntry[] = [];
          try {
            for (const [fieldName, fieldValue] of resolvedValues) {
              const filePath = join(deps.filesDir, `secret-${id}-${fieldName}`);
              await writePrivateFileAtomic(deps.filesDir, filePath, fieldValue);
              writtenPaths.push(filePath);
              files[fieldName] = filePath;
              newIndexEntries.push({ id: `${id}:${fieldName}`, expiresAt, file: filePath });
            }
            await writeIndex([...index, ...newIndexEntries]);
          } catch (error) {
            for (const written of writtenPaths) {
              await rm(written, { force: true }).catch(() => undefined);
            }
            throw error;
          }
          return { ok: true, delivery: "file", files, expiresAt };
        }

        // Single-value request answered with a configured secret-provider reference (`op://` or `cmd://`).
        if (answer.kind === "reference") {
          const ref = answer.reference.trim();
          if (!isValidSecretReference(ref)) {
            return { ok: false, note: `The secret reference provided for "${label}" is not valid.` };
          }
          if (delivery === "file") {
            const resolved = await resolveProviderRef(ref);
            if (resolved === undefined) {
              return {
                ok: false,
                note: `Could not resolve the secret reference for "${label}" from the configured secret provider.`,
              };
            }
            const path = join(deps.filesDir, `secret-${id}`);
            await writePrivateFileAtomic(deps.filesDir, path, resolved);
            await writeIndex([...index, { id, expiresAt, file: path }]);
            return { ok: true, delivery: "file", path, expiresAt };
          }
          // Reference delivery: store ONLY the provider reference — zero plaintext on disk.
          // Resolved live via `secretReferences.ts` at consumption time.
          const record: StoredRequest = { projectKey, expiresAt, secretReference: ref };
          await deps.credentials.save(`${SECRET_REQUEST_CREDENTIAL_PREFIX}${id}`, JSON.stringify(record));
          await writeIndex([...index, { id, expiresAt }]);
          return { ok: true, delivery: "reference", reference: `{{secret:${id}}}`, expiresAt };
        }

        if (answer.kind !== "value") {
          return { ok: false, note: `The answer for "${label}" did not match the requested fields.` };
        }
        if (answer.value === "") return { ok: false, note: `The user did not enter a value for "${label}".` };
        if (delivery === "file") {
          const path = join(deps.filesDir, `secret-${id}`);
          await writePrivateFileAtomic(deps.filesDir, path, answer.value);
          await writeIndex([...index, { id, expiresAt, file: path }]);
          return { ok: true, delivery: "file", path, expiresAt };
        }
        const record: StoredRequest = { projectKey, expiresAt, value: answer.value };
        await deps.credentials.save(`${SECRET_REQUEST_CREDENTIAL_PREFIX}${id}`, JSON.stringify(record));
        await writeIndex([...index, { id, expiresAt }]);
        return { ok: true, delivery: "reference", reference: `{{secret:${id}}}`, expiresAt };
      });
    },

    resolve(id, projectKey) {
      return serialize(async () => {
        const key = `${SECRET_REQUEST_CREDENTIAL_PREFIX}${id}`;
        let record: StoredRequest | undefined;
        try {
          const raw = await deps.credentials.load(key);
          record = raw ? (JSON.parse(raw) as StoredRequest) : undefined;
        } catch {
          record = undefined;
        }
        if (!record) return undefined;
        const expired = record.expiresAt <= now();
        // One use: a reference is gone as soon as it is asked for in the right project, or when it expired.
        if (expired || record.projectKey === projectKey) {
          await deps.credentials.delete(key);
          await writeIndex((await readIndex()).filter((entry) => entry.id !== id));
        }
        if (expired || record.projectKey !== projectKey) return undefined;
        if (typeof record.secretReference === "string") {
          return resolveProviderRef(record.secretReference);
        }
        return record.value;
      });
    },

    consumeFile(path) {
      return serialize(async () => {
        // Only a file this store delivered is ever removed; any other path is ignored.
        const index = await readIndex();
        if (!index.some((entry) => entry.file === path)) return;
        await rm(path, { force: true });
        await writeIndex(index.filter((entry) => entry.file !== path));
      });
    },

    sweep() {
      return serialize(async () => {
        const index = await readIndex();
        const expired = index.filter((entry) => entry.expiresAt <= now());
        for (const entry of expired) {
          if (entry.file) await rm(entry.file, { force: true });
          else await deps.credentials.delete(`${SECRET_REQUEST_CREDENTIAL_PREFIX}${entry.id}`);
        }
        if (expired.length > 0) await writeIndex(index.filter((entry) => entry.expiresAt > now()));
        return expired.length;
      });
    },
  };
}
