// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { ServerWorkflowWorkbench, type ServerWorkflowWorkbenchProps } from "../../workflows/index.js";

/** Owner projections and callbacks enter through props, never through a UI-owned runtime. */
export function SavedWorkflowLiveRunsPanel(props: ServerWorkflowWorkbenchProps) {
  return (
    <details className="mt-5 rounded-md border border-border text-ui-base">
      <summary className="cursor-pointer rounded-md px-4 py-3 font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        Live runs
      </summary>
      <ServerWorkflowWorkbench {...props} />
    </details>
  );
}
