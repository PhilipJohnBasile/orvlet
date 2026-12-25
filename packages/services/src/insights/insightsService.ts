// Local Host side of Settings → Insights (specs/task-history-insights.md, "Host and Settings"): the
// project's saved tasks are read through the workspace agent, analysed on this Mac, and only the
// aggregate report goes to the user's chosen model when they press Generate.
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import type { ModelSelection } from "@orvlet/shared";
import { IInsightsService, type InsightsGenerated } from "./insightsContract.js";
import {
  createWorkspaceCompletion,
  listProjectTasks,
  projectKey,
  projectMemoryDir,
  readMemoryExclusions,
  readTaskMessages,
  type HistoryAgent,
  type ProjectTarget,
} from "../memory/projectHistoryHost.js";
import { groundInsightsObservations } from "./insightsGrounding.js";
import {
  analyzeTaskHistory,
  generateInsightsObservations,
  renderInsightsReportHtml,
  saveInsightsReport,
  type InsightsReport,
  type InsightsTask,
} from "./taskHistoryInsights.js";

const MAX_TASKS = 200;
const KEPT_REPORTS = 5;
const READ_CONCURRENCY = 4;

export { IInsightsService } from "./insightsContract.js";
export type { InsightsGenerated } from "./insightsContract.js";

interface KeptReport {
  target: ProjectTarget;
  report: InsightsReport;
  generated?: InsightsGenerated;
}

async function mapLimited<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await run(items[index]!);
      }
    }),
  );
  return results;
}

export function createInsightsService(deps: {
  agent: HistoryAgent;
  dataRoot: () => string;
  readSelection: () => Promise<ModelSelection | null | undefined>;
  now?: () => number;
}): IInsightsService {
  const now = deps.now ?? Date.now;
  const reports = new Map<string, KeptReport>();
  const kept = (reportId: string): KeptReport => {
    const entry = reports.get(reportId);
    if (!entry) throw new Error("This report is no longer available. Build it again.");
    return entry;
  };

  return {
    async buildReport(params) {
      const target: ProjectTarget = {
        workspacePath: params.workspacePath,
        ...(params.workspaceIdentity?.trim() ? { workspaceIdentity: params.workspaceIdentity.trim() } : {}),
      };
      const [sessions, exclusions] = await Promise.all([
        listProjectTasks(deps.agent, target, MAX_TASKS),
        readMemoryExclusions(projectMemoryDir(deps.dataRoot(), target)),
      ]);
      const visible = sessions.filter((session) => !exclusions.taskIds.has(session.sessionId));
      const project = basename(target.workspacePath) || projectKey(target);
      const tasks: InsightsTask[] = await mapLimited(visible, READ_CONCURRENCY, async (session) => ({
        taskId: session.sessionId,
        project,
        title: session.title,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        messages: (await readTaskMessages(deps.agent, target, session.sessionId)) as unknown as InsightsTask["messages"],
      }));
      const report = analyzeTaskHistory(tasks, {
        now: now(),
        sensitiveTopics: exclusions.phrases,
        ...(params.since ? { since: params.since } : {}),
      });
      // Tasks hidden from memory are left out like sensitive ones.
      report.excluded.sensitive += sessions.length - visible.length;
      const reportId = randomUUID();
      reports.set(reportId, { target, report });
      while (reports.size > KEPT_REPORTS) reports.delete(reports.keys().next().value!);
      return { reportId, report };
    },
    async generate(params) {
      const entry = kept(params.reportId);
      const complete = createWorkspaceCompletion({
        agent: deps.agent,
        target: entry.target,
        readSelection: deps.readSelection,
        querySource: "insights-report",
      });
      let model = "";
      const observations = await generateInsightsObservations(entry.report, async (request) => {
        const result = await complete(request);
        model = `${result.selection.providerId}/${result.selection.modelId}`;
        return result.text;
      });
      const generated: InsightsGenerated = { ...groundInsightsObservations(entry.report, observations), model };
      entry.generated = generated;
      return generated;
    },
    async save(params) {
      const entry = kept(params.reportId);
      const html = renderInsightsReportHtml(entry.report, entry.generated);
      return { path: await saveInsightsReport(join(deps.dataRoot(), "insights"), html, now()) };
    },
  };
}
