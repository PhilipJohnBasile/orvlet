// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Close-many for the Pull requests view (row 3184, specs/github.md): rows are picked with a checkbox or dragged
// into the tray, the tray lists the numbers for confirmation, and each close reports GitHub's own result.
import { useState, type DragEvent } from "react";
import type { GitHubClosePullRequestsOutcome } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";

export const PULL_REQUEST_DRAG_TYPE = "application/x-orvlet-pull-request";

export function GitPullRequestCloseTray({
  workspacePath,
  workspaceIdentity,
  selected,
  onSelect,
  onClosed,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  selected: readonly number[];
  onSelect: (numbers: number[]) => void;
  onClosed: () => void;
}) {
  const { gitService } = useServices();
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [outcomes, setOutcomes] = useState<GitHubClosePullRequestsOutcome[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [over, setOver] = useState(false);

  const close = async () => {
    setPending(true);
    setError(null);
    try {
      const result = await gitService.closePullRequests({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        numbers: [...selected],
      });
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      setOutcomes(result.value);
      setConfirming(false);
      onSelect(result.value.filter((outcome) => !outcome.ok).map((outcome) => outcome.number));
      onClosed();
    } catch (nextError) {
      setError(getErrorMessage(nextError));
    } finally {
      setPending(false);
    }
  };

  return (
    <div
      data-testid="git-pr-close-tray"
      data-drop-over={over}
      className={`flex flex-col gap-1.5 rounded-lg border border-dashed px-3 py-2 ${over ? "border-foreground" : "border-border"}`}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes(PULL_REQUEST_DRAG_TYPE)) {
          event.preventDefault();
          setOver(true);
        }
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(event) => {
        setOver(false);
        const number = Number(event.dataTransfer.getData(PULL_REQUEST_DRAG_TYPE));
        if (Number.isSafeInteger(number) && number > 0 && !selected.includes(number)) {
          event.preventDefault();
          onSelect([...selected, number]);
        }
      }}
    >
      <div className="flex items-center gap-2">
        <p className="text-ui-sm">
          {selected.length === 0
            ? "Close tray: tick open pull requests or drag them here."
            : `${selected.length} selected: ${selected.map((n) => `#${n}`).join(", ")}`}
        </p>
        {selected.length > 0 && !confirming ? (
          <span className="ml-auto flex gap-1.5">
            <Button type="button" size="sm" variant="ghost" onClick={() => onSelect([])} data-testid="git-pr-close-clear">
              Clear
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={() => setConfirming(true)} data-testid="git-pr-close-review">
              Close selected…
            </Button>
          </span>
        ) : null}
      </div>
      {confirming ? (
        <div className="flex items-center gap-2" data-testid="git-pr-close-confirm">
          <p className="text-ui-base">
            Close {selected.length} pull {selected.length === 1 ? "request" : "requests"} on GitHub ({selected.map((n) => `#${n}`).join(", ")})? Closed pull requests can be reopened.
          </p>
          <span className="ml-auto flex gap-1.5">
            <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button type="button" size="sm" disabled={pending} onClick={() => void close()} data-testid="git-pr-close-go">
              Close {selected.length}
            </Button>
          </span>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="text-ui-base text-destructive">
          {error}
        </p>
      ) : null}
      {outcomes ? (
        <ul className="text-ui-sm" data-testid="git-pr-close-outcomes">
          {outcomes.map((outcome) => (
            <li key={outcome.number} data-outcome={outcome.ok ? "closed" : "refused"}>
              #{outcome.number}: {outcome.ok ? "closed" : `GitHub refused: ${outcome.error ?? "unknown error"}`}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** Drag handlers that carry a pull request number into the tray. */
export function closeDragProps(number: number) {
  return {
    draggable: true,
    onDragStart: (event: DragEvent) => {
      event.dataTransfer.setData(PULL_REQUEST_DRAG_TYPE, String(number));
      event.dataTransfer.effectAllowed = "move" as const;
    },
  };
}

export function CloseSelectBox({ number, selection, onChange }: { number: number; selection: readonly number[]; onChange: (next: number[]) => void }) {
  return (
    <input
      type="checkbox"
      aria-label={`Select pull request #${number} to close`}
      data-close-select={number}
      checked={selection.includes(number)}
      onChange={(event) => onChange(event.target.checked ? [...selection, number] : selection.filter((n) => n !== number))}
    />
  );
}
