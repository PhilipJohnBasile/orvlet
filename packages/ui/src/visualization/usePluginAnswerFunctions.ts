// Answer-card functions of the enabled plugins (specs/plugin-answer-functions.md, "Answer-tool
// path"). The renderer reads the bounded declarative table from the workspace's Host once and
// evaluates it with the same pure evaluator as every other card expression. A disabled plugin is
// absent from the listing, so its references become unavailable; no host code runs.
import { useEffect, useMemo, useState } from "react";
import {
  pluginAnswerFunctionResolver,
  readPluginAnswerFunctionTable,
  type PluginAnswerFunction,
} from "@orvlet/shared/plugin-answer-functions";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { isLocalAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";
import { useHtmlWidgetScope } from "./HtmlWidgetBlock.js";

interface Table {
  workspacePath: string;
  plugins: Array<{ pluginId: string; functions: PluginAnswerFunction[] }>;
}

export function usePluginAnswerFunctions() {
  const scope = useHtmlWidgetScope();
  const service = useOptionalBaseWorkspaceServices()?.pluginManagementService ?? null;
  const [table, setTable] = useState<Table | null>(null);
  const local =
    Boolean(scope?.workspacePath) &&
    isLocalAuthoringTarget({
      workspaceIdentity: scope?.workspaceIdentity,
      remoteSessionId: scope?.workspaceRemoteSessionId ?? null,
    });
  useEffect(() => {
    const list = service?.listPluginAnswerFunctions?.bind(service);
    if (!list || !local || !scope?.workspacePath) return;
    let live = true;
    list({
      workspacePath: scope.workspacePath,
      ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
    })
      .then((result) => {
        if (!live) return;
        const byPlugin = new Map<string, PluginAnswerFunction[]>();
        for (const entry of result.functions) {
          if (entry.error) continue;
          const parsed = readPluginAnswerFunctionTable([
            {
              name: entry.name,
              description: entry.description,
              arguments: entry.arguments,
              returns: entry.returns,
              ...(entry.format ? { format: entry.format } : {}),
              body: entry.body,
            },
          ]);
          const fn = parsed.functions[0];
          if (!fn) continue;
          const list = byPlugin.get(entry.pluginId) ?? [];
          list.push(fn);
          byPlugin.set(entry.pluginId, list);
        }
        setTable({
          workspacePath: scope.workspacePath!,
          plugins: [...byPlugin].map(([pluginId, functions]) => ({ pluginId, functions })),
        });
      })
      .catch(() => {
        if (live) setTable(null);
      });
    return () => {
      live = false;
    };
  }, [local, scope?.workspacePath, scope?.workspaceIdentity, service]);
  return useMemo(() => {
    if (!table || table.workspacePath !== scope?.workspacePath) return undefined;
    return pluginAnswerFunctionResolver(table.plugins);
  }, [table, scope?.workspacePath]);
}
