// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Writable-scope issue creation form for IssuesPage (specs/unified-issues-hub.md).
import { useState } from "react";
import { issueCursorKey, type IssueListResult } from "@orvlet/shared/unified-issues";
import { ChevronDownIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import { issueTrackerLabel } from "./issuePresentation.js";

type ResolvedScope = IssueListResult["scopes"][number];

export interface IssueCreateFormProps {
  writableScopes: readonly ResolvedScope[];
  onCreate: (input: { scope: ResolvedScope; title: string; body: string }) => Promise<void>;
  onCancel: () => void;
}

export function IssueCreateForm({ writableScopes, onCreate, onCancel }: IssueCreateFormProps) {
  const [scopeKey, setScopeKey] = useState<string>();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const first = writableScopes[0];
  if (!first) return null;
  const requiresSelection = first.tracker === "linear" &&
    writableScopes.filter((scope) => scope.tracker === "linear" && scope.projectId === first.projectId).length > 1;
  const scopeIdentity = (scope: ResolvedScope) => `${scope.projectId}:${issueCursorKey(scope.host, scope.scope)}`;
  const selectedScope = scopeKey === undefined
    ? requiresSelection ? undefined : first
    : writableScopes.find((scope) => scopeIdentity(scope) === scopeKey);

  const handleSubmit = async () => {
    if (!selectedScope || !title.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onCreate({ scope: selectedScope, title: title.trim(), body });
      setTitle("");
      setBody("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create issue.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      data-testid="issues-create-form"
      className="flex flex-col gap-2 border-b border-border bg-surface p-4"
      onSubmit={(event) => {
        event.preventDefault();
        void handleSubmit();
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" size="sm" variant="outline">
              <span>
                {selectedScope ? `${issueTrackerLabel(selectedScope.tracker)} · ${selectedScope.scope}` : "Select an issue scope"}
              </span>
              <ChevronDownIcon aria-hidden="true" className="size-3" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {writableScopes.map((scope) => (
              <DropdownMenuItem
                key={scopeIdentity(scope)}
                onSelect={() => setScopeKey(scopeIdentity(scope))}
              >
                {issueTrackerLabel(scope.tracker)} · {scope.scope}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <Input
          aria-label="New issue title"
          placeholder="Issue title"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          className="flex-1"
        />
      </div>
      <Textarea
        aria-label="New issue description"
        placeholder="Describe the issue…"
        value={body}
        onChange={(event) => setBody(event.target.value)}
      />
      {error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={busy || !selectedScope || !title.trim()}>
          {busy ? "Creating…" : "Create issue"}
        </Button>
      </div>
    </form>
  );
}
