// Draft helpers of the provider card's Authentication group (specs/cloud-provider-credentials.md).
import {
  AWS_PROFILE_NAME_PATTERN,
  AWS_REGION_PATTERN,
  credentialSourceIssue,
  PROVIDER_KEY_HELPER_MAX_TIMEOUT_MS,
  PROVIDER_KEY_HELPER_MAX_TTL_SECONDS,
  PROVIDER_KEY_HELPER_MIN_TIMEOUT_MS,
  type ProviderApiType,
  type ProviderCredentialSource,
  type ProviderCredentialSourceType,
} from "@orvlet/provider";

export type SourceChoice = "api-key" | ProviderCredentialSourceType;
export type AwsKeysChoice = "profile" | "environment" | "stored";

export interface CredentialSourceDraft {
  readonly choice: SourceChoice;
  readonly commandText: string;
  readonly ttl: string;
  readonly timeoutSeconds: string;
  readonly region: string;
  readonly awsKeys: AwsKeysChoice;
  readonly profile: string;
  readonly credentialsFile: string;
}

/** The sources the provider's API format accepts, API key first. */
export function availableSourceChoices(apiType: ProviderApiType, hasKeyPool: boolean): SourceChoice[] {
  const sources: ProviderCredentialSourceType[] = ["command", "aws", "google-adc"];
  return ["api-key", ...sources.filter((type) => !credentialSourceIssue(type, apiType, hasKeyPool))];
}

/** One argument per line; blank lines are ignored. */
export function parseHelperCommand(text: string): string[] {
  return text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
}

/** Stored AWS keys are one credential value: `ACCESS_KEY_ID:SECRET_ACCESS_KEY[:SESSION_TOKEN]`. */
export function joinStoredAwsKeys(accessKeyId: string, secretAccessKey: string, sessionToken: string): string {
  return [accessKeyId.trim(), secretAccessKey.trim(), sessionToken.trim()].filter(Boolean).join(":");
}

/** The draft of a saved source (or of none). */
export function draftFromSource(saved: ProviderCredentialSource | null): CredentialSourceDraft {
  return {
    choice: saved?.type ?? "api-key",
    commandText: saved?.type === "command" ? saved.command.join("\n") : "",
    ttl: saved?.type === "command" && saved.ttlSeconds !== undefined ? String(saved.ttlSeconds) : "",
    timeoutSeconds: saved?.type === "command" && saved.timeoutMs !== undefined ? String(saved.timeoutMs / 1_000) : "",
    region: saved?.type === "aws" ? saved.region : "",
    awsKeys: saved?.type === "aws" ? saved.keys : "profile",
    profile: saved?.type === "aws" ? (saved.profile ?? "") : "",
    credentialsFile: saved?.type === "google-adc" ? (saved.credentialsFile ?? "") : "",
  };
}

/** The source to save for a draft, null for "API key", or an error message. */
export function sourceFromDraft(draft: CredentialSourceDraft): ProviderCredentialSource | null | string {
  switch (draft.choice) {
    case "api-key":
      return null;
    case "command": {
      const command = parseHelperCommand(draft.commandText);
      if (command.length === 0) return "Enter the helper program and its arguments, one per line.";
      const ttlSeconds = draft.ttl.trim() ? Number(draft.ttl) : undefined;
      if (
        ttlSeconds !== undefined &&
        (!Number.isInteger(ttlSeconds) || ttlSeconds < 0 || ttlSeconds > PROVIDER_KEY_HELPER_MAX_TTL_SECONDS)
      ) {
        return `Use a cache time between 0 and ${PROVIDER_KEY_HELPER_MAX_TTL_SECONDS} seconds.`;
      }
      const timeoutMs = draft.timeoutSeconds.trim() ? Math.round(Number(draft.timeoutSeconds) * 1_000) : undefined;
      if (
        timeoutMs !== undefined &&
        (!Number.isFinite(timeoutMs) ||
          timeoutMs < PROVIDER_KEY_HELPER_MIN_TIMEOUT_MS ||
          timeoutMs > PROVIDER_KEY_HELPER_MAX_TIMEOUT_MS)
      ) {
        return `Use a timeout between ${PROVIDER_KEY_HELPER_MIN_TIMEOUT_MS / 1_000} and ${PROVIDER_KEY_HELPER_MAX_TIMEOUT_MS / 1_000} seconds.`;
      }
      return {
        type: "command",
        command,
        ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      };
    }
    case "aws": {
      const region = draft.region.trim();
      if (!AWS_REGION_PATTERN.test(region)) return "Enter the AWS region your models are enabled in, for example in the form aa-bbbb-1.";
      const profile = draft.profile.trim();
      if (draft.awsKeys === "profile" && profile && !AWS_PROFILE_NAME_PATTERN.test(profile)) {
        return "The profile name is not valid.";
      }
      return {
        type: "aws",
        region,
        keys: draft.awsKeys,
        ...(draft.awsKeys === "profile" && profile ? { profile } : {}),
      };
    }
    case "google-adc": {
      const path = draft.credentialsFile.trim();
      if (path && !path.startsWith("/")) return "Use an absolute file path, or leave it empty.";
      return { type: "google-adc", ...(path ? { credentialsFile: path } : {}) };
    }
  }
}
