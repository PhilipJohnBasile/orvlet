// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// One status line per plugin that failed to load (specs/plugin-load-failure-notice.md, ledger row 2557).
import { PlugZapIcon } from "lucide-react";
import { memo } from "react";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { usePluginLoadFailures } from "./usePluginLoadFailures.js";

export interface PluginLoadFailureNoticesProps {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
}

function PluginLoadFailureNoticesImpl({ workspacePath, workspaceIdentity, remoteSessionId }: PluginLoadFailureNoticesProps) {
  const { intl } = useOrvletIntl();
  const failures = usePluginLoadFailures(workspacePath, workspaceIdentity, remoteSessionId);
  if (failures.length === 0) return null;
  return (
    <div className="flex w-full flex-col gap-1" data-testid="plugin-load-failures">
      {failures.map((failure) => (
        <div
          key={failure.key}
          role="status"
          data-testid="plugin-load-failure"
          className="flex w-full items-center gap-2 rounded-lg border border-border bg-surface-subtle px-3 py-2 text-ui-sm text-foreground-subtle"
        >
          <PlugZapIcon className="size-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            {intl.formatMessage({ id: "chat.pluginLoadFailed.notice" }, { plugin: failure.plugin, message: failure.message })}
          </span>
        </div>
      ))}
    </div>
  );
}

export const PluginLoadFailureNotices = memo(PluginLoadFailureNoticesImpl);
