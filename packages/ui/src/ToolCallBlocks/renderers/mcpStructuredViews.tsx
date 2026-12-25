// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Views of the MCP tool result card (specs/mcp-result-card.md, row 2080): the argument key/value list, the
// collapsed JSON tree of structured content and the sign-in action of a failed call.
import { useCallback, useState } from "react";
import { ChevronRightIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import {
  initialOpenPointers,
  jsonChildren,
  jsonKind,
  jsonPointer,
  visibleJsonChildren,
  type McpArgumentEntry,
} from "./mcpResultModel.js";

export function McpArgumentList({ entries }: { entries: readonly McpArgumentEntry[] }) {
  if (entries.length === 0) return null;
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-ui-base" data-testid="mcp-argument-list">
      {entries.map((entry) => (
        <div key={entry.key} className="contents">
          <dt className="font-mono text-foreground-subtlest">{entry.key}</dt>
          <dd className="min-w-0 whitespace-pre-wrap break-words font-mono text-foreground">{entry.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Leaf({ value }: { value: unknown }) {
  const kind = jsonKind(value);
  const text = kind === "string" ? JSON.stringify(value) : String(value);
  return <span className={kind === "string" ? "break-words text-foreground" : "text-foreground-subtle"}>{text}</span>;
}

function JsonNode({
  label,
  value,
  pointer,
  open,
  shownAll,
  onToggle,
  onShowAll,
}: {
  label: string;
  value: unknown;
  pointer: string;
  open: ReadonlySet<string>;
  shownAll: ReadonlySet<string>;
  onToggle: (pointer: string) => void;
  onShowAll: (pointer: string) => void;
}) {
  const { intl } = useOrvletIntl();
  const kind = jsonKind(value);
  const children = jsonChildren(value);
  if (children.length === 0 || (kind !== "object" && kind !== "array")) {
    return (
      <li className="flex min-w-0 gap-2 py-0.5" data-json-node={pointer}>
        <span className="shrink-0 font-mono text-foreground-subtlest">{label}</span>
        {kind === "object" ? <span className="text-foreground-subtle">{"{}"}</span> : kind === "array" ? <span className="text-foreground-subtle">[]</span> : <Leaf value={value} />}
      </li>
    );
  }
  const expanded = open.has(pointer);
  const { shown, hidden } = visibleJsonChildren(value, shownAll.has(pointer));
  return (
    <li className="min-w-0 py-0.5" data-json-node={pointer}>
      <button
        type="button"
        className="flex items-center gap-1 text-left font-mono"
        aria-expanded={expanded}
        onClick={() => onToggle(pointer)}
      >
        <ChevronRightIcon className={`size-3.5 shrink-0 transition-transform ${expanded ? "rotate-90" : ""}`} aria-hidden="true" />
        <span className="text-foreground-subtlest">{label}</span>
        <span className="text-foreground-subtle">{kind === "array" ? `[${children.length}]` : `{${children.length}}`}</span>
      </button>
      {expanded ? (
        <ul className="ml-4 border-l border-border pl-3">
          {shown.map(([key, child]) => (
            <JsonNode
              key={key}
              label={key}
              value={child}
              pointer={jsonPointer(pointer, key)}
              open={open}
              shownAll={shownAll}
              onToggle={onToggle}
              onShowAll={onShowAll}
            />
          ))}
          {hidden > 0 ? (
            <li>
              <Button type="button" variant="ghost" size="sm" onClick={() => onShowAll(pointer)} data-testid="mcp-tree-show-all">
                {intl.formatMessage({ id: "chat.toolCall.mcp.showAll" }, { count: String(hidden) })}
              </Button>
            </li>
          ) : null}
        </ul>
      ) : null}
    </li>
  );
}

/** Structured content as a collapsed tree under one disclosure (size rules: specs/mcp-result-card.md). */
export function McpStructuredTree({ value }: { value: unknown }) {
  const { intl } = useOrvletIntl();
  const [revealed, setRevealed] = useState(false);
  const [open, setOpen] = useState<ReadonlySet<string> | null>(null);
  const [shownAll, setShownAll] = useState<ReadonlySet<string>>(new Set());
  const currentOpen = open ?? initialOpenPointers(value);
  const toggle = useCallback(
    (pointer: string) => {
      const next = new Set(open ?? initialOpenPointers(value));
      if (next.has(pointer)) next.delete(pointer);
      else next.add(pointer);
      setOpen(next);
    },
    [open, value],
  );
  const showAll = useCallback((pointer: string) => setShownAll((previous) => new Set(previous).add(pointer)), []);
  return (
    <section className="space-y-1.5" data-testid="mcp-structured-content">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="-ml-2 text-foreground-subtlest hover:bg-transparent hover:text-foreground"
        aria-expanded={revealed}
        onClick={() => setRevealed((previous) => !previous)}
      >
        <ChevronRightIcon className={`size-3.5 transition-transform ${revealed ? "rotate-90" : ""}`} aria-hidden="true" />
        {intl.formatMessage({ id: "chat.toolCall.mcp.structured" })}
      </Button>
      {revealed ? (
        <ul className="max-h-72 overflow-auto rounded-xl border border-border bg-card p-2 text-ui-sm" data-testid="mcp-json-tree">
          <JsonNode label="result" value={value} pointer="" open={currentOpen} shownAll={shownAll} onToggle={toggle} onShowAll={showAll} />
        </ul>
      ) : null}
    </section>
  );
}

/** One button to Settings → MCP for a failure that needs a sign-in, instead of a command-line instruction. */
export function McpSignInAction() {
  const { intl } = useOrvletIntl();
  const openSettingsTab = useOptionalTabStore((state) => state.openSettingsTab);
  if (!openSettingsTab) return null;
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      data-testid="mcp-sign-in-action"
      onClick={() => {
        setPendingSettingsSectionIntent("mcp");
        openSettingsTab();
      }}
    >
      {intl.formatMessage({ id: "chat.toolCall.mcp.signIn" })}
    </Button>
  );
}
