// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3194 + WS-2E: Settings > Keyboard > Rules with searchable action picker, explicit
// default-shortcut unassigning (`unassigned`), and `composerEmpty` condition chips.
import { useMemo, useState } from "react";
import { SHORTCUT_COMMANDS } from "@orvlet/shared";
import {
  SHORTCUT_WHEN_CONDITIONS,
  UNASSIGNED_SHORTCUT_COMMAND,
  createUnassignShortcutRule,
  parseShortcutRules,
  type ShortcutRule,
} from "@orvlet/shared/shortcut-rules";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";

const EXAMPLE = `[
  { "key": "CmdOrCtrl+Shift+t", "command": "toggleTerminal", "when": "!terminalFocus" },
  { "key": "Escape", "command": "toggleSidebar", "when": "sidebarFocus && !turnRunning" }
]`;

interface ActionOption {
  id: string;
  label: string;
  defaultKeys: string;
}

const ALL_ACTION_OPTIONS: readonly ActionOption[] = [
  {
    id: UNASSIGNED_SHORTCUT_COMMAND,
    label: "Unassign default shortcut (pass key through)",
    defaultKeys: "",
  },
  ...SHORTCUT_COMMANDS.map((entry) => ({
    id: entry.id,
    label: entry.id,
    defaultKeys: entry.defaultBindings.join(", "),
  })),
];

function appendRuleToText(currentText: string, nextRule: ShortcutRule): string {
  const trimmed = currentText.trim();
  let list: unknown[] = [];
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = [];
    }
  }
  return JSON.stringify([...list, nextRule], null, 2);
}

export interface ShortcutRulesEditorProps {
  value?: string;
  onSave?: (nextText: string) => void | Promise<void>;
}

export function ShortcutRulesEditor(props: ShortcutRulesEditorProps = {}) {
  if (props.value !== undefined) {
    return (
      <ShortcutRulesEditorView
        saved={props.value}
        onSave={(nextText) =>
          Promise.resolve(props.onSave?.(nextText)).catch((error: unknown) =>
            logger.warn("[shortcuts] could not save the rules", error),
          )
        }
      />
    );
  }
  return <ConnectedShortcutRulesEditor />;
}

function ConnectedShortcutRulesEditor() {
  const { settings, update } = useSettings();
  return (
    <ShortcutRulesEditorView
      saved={settings?.shortcutRulesText ?? ""}
      onSave={(nextText) =>
        update({ shortcutRulesText: nextText }).catch((error: unknown) =>
          logger.warn("[shortcuts] could not save the rules", error),
        )
      }
    />
  );
}

function ShortcutRulesEditorView({
  saved,
  onSave,
}: {
  saved: string;
  onSave: (nextText: string) => Promise<void>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [actionQuery, setActionQuery] = useState("");
  const [selectedAction, setSelectedAction] = useState<string>("task.regenerateTitle");
  const [keyInput, setKeyInput] = useState("");
  const [whenInput, setWhenInput] = useState("");
  const text = draft ?? saved;
  const parsed = useMemo(() => parseShortcutRules(text), [text]);
  const dirty = draft !== null && draft !== saved;

  const filteredActions = useMemo(() => {
    const q = actionQuery.trim().toLowerCase();
    if (!q) return ALL_ACTION_OPTIONS.slice(0, 12);
    return ALL_ACTION_OPTIONS.filter(
      (opt) =>
        opt.id.toLowerCase().includes(q) ||
        opt.label.toLowerCase().includes(q) ||
        opt.defaultKeys.toLowerCase().includes(q),
    ).slice(0, 12);
  }, [actionQuery]);

  const handleAddRule = (unassignOnly = false) => {
    const trimmedKey = keyInput.trim();
    if (!trimmedKey) return;
    const rule: ShortcutRule = unassignOnly
      ? createUnassignShortcutRule(trimmedKey, whenInput)
      : {
          key: trimmedKey,
          command: selectedAction,
          ...(whenInput.trim() ? { when: whenInput.trim() } : {}),
        };
    setDraft(appendRuleToText(text, rule));
    setKeyInput("");
    setWhenInput("");
  };

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3" data-testid="settings-shortcut-rules">
      <span className="text-ui-base font-medium text-foreground">Rules</span>
      <p className="text-ui-sm text-foreground-subtle">
        Key rules with an optional <code>when</code> condition. The last rule that matches wins. Use{" "}
        <code>unassigned</code> to disable a built-in default binding. Conditions:{" "}
        {SHORTCUT_WHEN_CONDITIONS.join(", ")}; combine them with <code>!</code>, <code>&amp;&amp;</code>,{" "}
        <code>||</code> and parentheses. A rule that cannot be read is ignored.
      </p>

      <div className="flex flex-col gap-2 rounded-md border border-border bg-surface p-2.5" data-testid="shortcut-rule-builder">
        <div className="grid gap-2 sm:grid-cols-2">
          <Input
            aria-label="Search shortcut actions"
            placeholder="Search actions (e.g. task.regenerateTitle, unassigned)…"
            value={actionQuery}
            onChange={(event) => setActionQuery(event.target.value)}
            data-testid="shortcut-rule-action-search"
          />
          <Input
            aria-label="Key binding"
            placeholder="Key (e.g. CmdOrCtrl+Shift+r)"
            value={keyInput}
            onChange={(event) => setKeyInput(event.target.value)}
            data-testid="shortcut-rule-key-input"
          />
        </div>
        <div
          role="listbox"
          aria-label="Matching shortcut actions"
          className="flex max-h-28 flex-wrap gap-1 overflow-y-auto"
          data-testid="shortcut-rule-action-list"
        >
          {filteredActions.map((option) => {
            const active = selectedAction === option.id;
            return (
              <button
                key={option.id}
                type="button"
                role="option"
                aria-selected={active}
                data-testid={`shortcut-rule-action-${option.id}`}
                onClick={() => setSelectedAction(option.id)}
                className={`rounded-md border px-2 py-0.5 text-ui-xs transition-colors ${
                  active
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-card text-foreground hover:bg-hover"
                }`}
              >
                {option.id}
              </button>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Input
            aria-label="When condition"
            placeholder="Optional when condition (e.g. composerFocus && composerEmpty)"
            value={whenInput}
            onChange={(event) => setWhenInput(event.target.value)}
            data-testid="shortcut-rule-when-input"
            className="min-w-48 flex-1"
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!keyInput.trim()}
            data-testid="shortcut-rule-add"
            onClick={() => handleAddRule(false)}
          >
            Add binding rule
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={!keyInput.trim()}
            data-testid="shortcut-rule-unassign-add"
            onClick={() => handleAddRule(true)}
          >
            Unassign default
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {SHORTCUT_WHEN_CONDITIONS.map((cond) => (
            <button
              key={cond}
              type="button"
              data-testid={`shortcut-when-chip-${cond}`}
              onClick={() =>
                setWhenInput((prev) => (prev.trim() ? `${prev.trim()} && ${cond}` : cond))
              }
              className="rounded border border-border bg-background-alt px-1.5 py-0.5 font-mono text-ui-xs text-foreground-subtle hover:bg-hover hover:text-foreground"
            >
              {cond}
            </button>
          ))}
        </div>
      </div>

      <Textarea
        aria-label="Keyboard rules"
        data-testid="settings-shortcut-rules-json"
        className="min-h-32 rounded-md border-input-border bg-surface font-mono text-ui-sm"
        placeholder={EXAMPLE}
        value={text}
        onChange={(event) => setDraft(event.target.value)}
      />
      {parsed.issues.length > 0 ? (
        <ul className="flex flex-col gap-1" data-testid="settings-shortcut-rules-issues">
          {parsed.issues.map((issue) => (
            <li key={`${issue.index}:${issue.message}`} className="text-ui-sm text-destructive">
              {issue.index >= 0 ? `Rule ${issue.index + 1} is ignored: ` : ""}
              {issue.message}
            </li>
          ))}
        </ul>
      ) : parsed.rules.length > 0 ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="settings-shortcut-rules-count">
          {parsed.rules.length} rule{parsed.rules.length === 1 ? "" : "s"} active.
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" disabled={!dirty} onClick={() => setDraft(null)}>
          Revert
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={!dirty}
          data-testid="settings-shortcut-rules-save"
          onClick={() => {
            void onSave(text).then(() => setDraft(null));
          }}
        >
          Save rules
        </Button>
      </div>
    </div>
  );
}
