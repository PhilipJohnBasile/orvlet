// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { useState } from "react";
import type { IssueDetail, IssueProjectDescriptor } from "@orvlet/shared/unified-issues";
import type { IIssueService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";

interface IssueEditorProps {
  detail: IssueDetail;
  issueService?: Pick<IIssueService, "update">;
  project?: IssueProjectDescriptor;
  onMutated?: () => void;
}

export function IssueEditor({ detail, issueService, project, onMutated }: IssueEditorProps) {
  const [baseline, setBaseline] = useState<IssueDetail | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState("");
  if (!detail.writable || !detail.capabilities.edit || !issueService?.update) return null;
  if (!baseline)
    return (
      <div className="flex items-center gap-2">
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            setFeedback("");
            setBaseline(detail);
          }}
        >
          Edit issue
        </Button>
        {feedback && (
          <span role="status" className="text-ui-sm">
            {feedback}
          </span>
        )}
      </div>
    );

  const labels = baseline.labels.map((label) => label.name).join("\n");
  const assignees = baseline.assignees.map((actor) => actor.login).join("\n");
  const lines = (value: string) =>
    value
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={async (event) => {
        event.preventDefault();
        if (saving) return;
        const data = new window.FormData(event.currentTarget);
        const title = String(data.get("title") ?? "").trim();
        const body = String(data.get("body") ?? "");
        if (!title) {
          setFeedback("Enter an issue title.");
          return;
        }
        const nextLabels = String(data.get("labels") ?? "");
        const nextAssignees = String(data.get("assignees") ?? "");
        const changes = {
          ...(title !== baseline.title ? { title } : {}),
          ...(body !== baseline.body ? { body } : {}),
          ...(detail.capabilities.labels && nextLabels !== labels
            ? { labels: lines(nextLabels) }
            : {}),
          ...(detail.capabilities.assignees && nextAssignees !== assignees
            ? { assignees: lines(nextAssignees) }
            : {}),
        };
        if (!Object.keys(changes).length) {
          setBaseline(null);
          return;
        }
        setSaving(true);
        try {
          const { projectId, tracker, host, scope, key } = detail;
          await issueService.update({ projectId, tracker, host, scope, key, ...changes }, project);
          setBaseline(null);
          setFeedback("Issue updated.");
          onMutated?.();
        } catch (error) {
          setFeedback(error instanceof Error ? error.message : "Could not update issue.");
        } finally {
          setSaving(false);
        }
      }}
    >
      <Input
        name="title"
        aria-label="Issue title"
        required
        maxLength={1024}
        defaultValue={baseline.title}
      />
      <Textarea
        name="body"
        aria-label="Issue description"
        maxLength={65536}
        defaultValue={baseline.body}
      />
      {detail.capabilities.labels && (
        <label className="text-ui-sm">
          Labels (one per line)
          <Textarea name="labels" defaultValue={labels} />
        </label>
      )}
      {detail.capabilities.assignees && (
        <label className="text-ui-sm">
          Assignees (one per line)
          <Textarea name="assignees" defaultValue={assignees} />
        </label>
      )}
      {feedback && (
        <p role="status" className="text-ui-sm">
          {feedback}
        </p>
      )}
      <div className="flex gap-1">
        <Button type="submit" size="sm" disabled={saving}>
          Save changes
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={saving}
          onClick={() => {
            setBaseline(null);
            setFeedback("");
          }}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}
