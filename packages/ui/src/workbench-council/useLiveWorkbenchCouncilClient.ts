// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * React 19 StrictMode-safe hook adapting the active workspace's Local Host / remote
 * ICouncilChannelService into a structural WorkbenchCouncilRuntimeClient with graceful
 * null fallback when a test harness or older Host omits the channel
 * (specs/council-r7-seat2-live-desktop-wiring.md).
 *
 * Strictly browser-safe: zero @orvlet/services, zero @orvlet/server, zero Node builtins.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  createCouncilChannelClient,
  resolveCouncilChannelServiceFromAccessor,
  type CouncilChannelClient,
} from "@orvlet/client";
import type {
  WorkbenchCouncilRuntimeClient,
  WorkbenchWorkspaceScope,
} from "./useWorkbenchCouncilController.js";

export interface UseLiveWorkbenchCouncilClientOptions {
  /** Active workspace services accessor (or ServiceCollection / IChannelClient / ICouncilChannelService). */
  readonly services?: unknown;
  /** Optional fallback Local Host services accessor; omit for remote workspace targets to preserve isolation. */
  readonly fallbackServices?: unknown;
  /** Set false while a remote workspace is disconnected/reconnecting so no premature RPCs run. */
  readonly enabled?: boolean;
  /** Optional error callback for snapshot listener failures. */
  readonly onListenerError?: (workspaceKey: string, error: unknown) => void;
}

interface ClientBinding {
  readonly service: NonNullable<ReturnType<typeof resolveCouncilChannelServiceFromAccessor>>;
  readonly client: CouncilChannelClient;
}

/**
 * Normalizes active workspace path + optional remote identity into a WorkbenchWorkspaceScope
 * whose canonical key is `workspaceIdentity?.trim() || workspacePath.trim()`.
 */
export function resolveCouncilWorkspaceScope(
  workspacePath: string | null | undefined,
  workspaceIdentity?: string | null,
): WorkbenchWorkspaceScope | null {
  const trimmedPath = workspacePath?.trim();
  if (!trimmedPath) return null;
  const trimmedIdentity = workspaceIdentity?.trim();
  return trimmedIdentity
    ? { workspacePath: trimmedPath, workspaceIdentity: trimmedIdentity }
    : { workspacePath: trimmedPath };
}

export function useLiveWorkbenchCouncilClient(
  options: UseLiveWorkbenchCouncilClientOptions,
): WorkbenchCouncilRuntimeClient | null {
  const enabled = options.enabled ?? true;
  const onListenerErrorRef = useRef(options.onListenerError);
  onListenerErrorRef.current = options.onListenerError;

  const channelService = useMemo(() => {
    if (!enabled) return null;
    return (
      resolveCouncilChannelServiceFromAccessor(options.services) ??
      resolveCouncilChannelServiceFromAccessor(options.fallbackServices)
    );
  }, [enabled, options.services, options.fallbackServices]);

  const [binding, setBinding] = useState<ClientBinding | null>(null);

  useEffect(() => {
    if (!channelService) {
      setBinding(null);
      return;
    }

    const client = createCouncilChannelClient(channelService, {
      onListenerError: (workspaceKey, error) => onListenerErrorRef.current?.(workspaceKey, error),
    });
    setBinding({ service: channelService, client });

    return () => {
      client.dispose();
    };
  }, [channelService]);

  if (
    !channelService ||
    !binding ||
    binding.service !== channelService ||
    binding.client.isDisposed()
  ) {
    return null;
  }
  return binding.client;
}
