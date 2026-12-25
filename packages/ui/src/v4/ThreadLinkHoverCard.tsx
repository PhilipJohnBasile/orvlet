// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card.js";

export function ThreadLinkHoverCard({
  href, title, status, branch, workspace, lastUpdated,
}: {
  href: string;
  title: string;
  status: string;
  branch?: string;
  workspace?: string;
  lastUpdated: string;
}) {
  const boundedTitle = title.slice(0, 160);
  return (
    <HoverCard>
      <HoverCardTrigger asChild>
        <a href={href} className="text-link underline">@{boundedTitle}</a>
      </HoverCardTrigger>
      <HoverCardContent className="w-64 space-y-1 break-words text-ui-xs">
        <p className="text-ui-sm font-medium">{boundedTitle}</p>
        <p>{status.slice(0, 80)}</p>
        {branch && <p>Branch {branch.slice(0, 120)}</p>}
        {workspace && <p>Workspace {workspace.slice(0, 120)}</p>}
        <p>Updated {lastUpdated.slice(0, 80)}</p>
      </HoverCardContent>
    </HoverCard>
  );
}
