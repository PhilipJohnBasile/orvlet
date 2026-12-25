// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The reason a failed turn keeps in its persisted turn header (specs/failed-turn-notice.md). The header is
// part of the transcript and can be exported or shared, so only the error code and a redacted, bounded
// message are kept: never the error detail or the underlying error. Pure.
import { redactSecretText } from "@orvlet/shared/secret-text-redaction";
import { TURN_FAILURE_MESSAGE_MAX_CHARS, type TurnFailure } from "@orvlet/shared/orvlet-protocol-v4";

const TURN_FAILURE_CODE_MAX_CHARS = 120;
// `Header: value` lines for request headers that commonly carry credentials, in case a provider echoes them.
const CREDENTIAL_HEADER_PATTERN =
  /\b(?:authorization|proxy-authorization|x-api-key|api-key|x-goog-api-key|cookie|set-cookie)\s*[:=]\s*[^\n,;]{1,512}/gi;
// Long unbroken key-like runs (hex or base64-ish) that no known token shape caught.
const KEY_LIKE_RUN_PATTERN = /\b[A-Za-z0-9_\-+/]{40,512}={0,2}/g;

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** Redacts and bounds a provider or runtime error message for durable storage. */
export function redactTurnFailureMessage(message: string): string {
  // Cut early so a huge provider body never reaches the regexes in full.
  let text = message.slice(0, TURN_FAILURE_MESSAGE_MAX_CHARS * 8);
  text = text.replace(CREDENTIAL_HEADER_PATTERN, (match) => {
    const separator = match.search(/[:=]/);
    return `${match.slice(0, separator + 1)} [REDACTED]`;
  });
  text = redactSecretText(text);
  text = text.replace(KEY_LIKE_RUN_PATTERN, (run) => (/[0-9]/.test(run) && /[A-Za-z]/.test(run) ? "[REDACTED]" : run));
  text = text.replace(/\s+/g, " ").trim();
  return clip(text, TURN_FAILURE_MESSAGE_MAX_CHARS);
}

/** The `failure` record for a turn header, from the same values the projection writes to `control.lastError`. */
export function summarizeTurnFailure(code: string, message: string | undefined): TurnFailure {
  const safeCode =
    clip(redactSecretText(code.slice(0, 1024)).replace(/\s+/g, " ").trim(), TURN_FAILURE_CODE_MAX_CHARS) ||
    "fault.runtime.unknown";
  return { code: safeCode, message: redactTurnFailureMessage(message ?? "") };
}
