// SPDX-License-Identifier: Apache-2.0
// No Full access in an unattended turn (specs/dec-2026-audit-council-upgrades.md, ledger row #3453):
// the turn's durable notice and log line when its stored mode is Full access.
import { resolveUnattendedPermissionMode, unattendedFullAccessNotice } from "@orvlet/shared/dec2026-audit-hardening";
import type { TraceContext } from "@orvlet/contracts";
import { SessionEventType } from "./deps.js";
import { readRuntimePermissionMode } from "./execution-state.js";
import type { AgentRuntimeInternal } from "./internal.js";
import { activeUnattendedTurnOrigin, fullAccessAttenuationOrigin } from "./unattended-mode-latch.js";

/**
 * At the start of an unattended turn whose stored mode is Full access: records the durable notice
 * (shown in the transcript) and logs it. Nothing is rewritten.
 */
export async function noteUnattendedFullAccessAttenuation(
  runtime: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<void> {
  const origin = fullAccessAttenuationOrigin(runtime, activeUnattendedTurnOrigin(runtime));
  const storedMode = readRuntimePermissionMode(runtime);
  if (!origin || !resolveUnattendedPermissionMode(origin, storedMode).attenuated) return;
  const summary = unattendedFullAccessNotice(origin);
  runtime.logger?.warn?.(summary, {
    event: "runtime.unattended_mode_latch.full_access_attenuated",
    module: "core.runtime",
    origin,
    mode: storedMode,
  });
  const event = runtime.createEvent(
    SessionEventType.UnattendedFullAccessAttenuated,
    { origin, storedMode: storedMode as "yolo" | "turbo", effectiveMode: "build", summary },
    traceContext,
  );
  await runtime.appendEvent(event, traceContext);
}
