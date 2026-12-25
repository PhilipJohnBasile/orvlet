/** Sidebar entry for MCP tool calls from API keys waiting for the user (specs/engine-api-mcp-tools.md). */
import { useEffect, useState } from "react";
import { KeyRoundIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { apiToolApprovals } from "./apiToolApprovals.js";
import { openApiToolApprovals } from "./ApiToolHost.js";

export function ApiToolApprovalsIndicator() {
  const [waiting, setWaiting] = useState(apiToolApprovals.all());
  useEffect(() => apiToolApprovals.subscribe(() => setWaiting(apiToolApprovals.all())), []);
  if (waiting.length === 0) return null;
  const first = waiting[0]!;
  return (
    <Button
      type="button"
      variant="ghost"
      size="lg"
      className="w-full justify-start gap-2 text-warning hover:bg-surface-hover"
      onClick={openApiToolApprovals}
      data-testid="api-tool-approvals-indicator"
      title={`“${first.request.keyName}” wants to use “${first.request.tool}” from ${first.request.server}`}
    >
      <KeyRoundIcon className="size-4" aria-hidden="true" />
      <span className="truncate">
        {waiting.length === 1 ? "API request waiting" : `${waiting.length} API requests waiting`}
      </span>
    </Button>
  );
}
