// The CLI task-command boundary: bootstrap owns the session store, this adapter owns selected files.
import { resolve } from "node:path";
import { homedir } from "node:os";
import { z } from "zod";
import type { BootstrapModule, RunDependencies } from "./cli-types.js";
import type { CommandCenterDeps, CommandCenterTask, CommandCenterTaskListOptions } from "./command-center/types.js";
import { loadBootstrapModule } from "./bootstrap-loader.js";
import { readTaskCommandFile, writeTaskCommandFile } from "./task-command-files.js";
import { listCursorConversations as readCursorConversationList, readCursorConversation as readCursorConversationById } from "./cursor-chat-database.v153-row-1395.js";

const taskSchema = z.object({
  id: z.string(), title: z.string(), directory: z.string(), workspaceIdentity: z.string().optional(),
  parentId: z.string().optional(), archived: z.boolean(), createdAt: z.number().finite(), updatedAt: z.number().finite(),
});

export type TaskCommandBootstrap = Pick<BootstrapModule,
  "listOrvletSessions" | "readOrvletSession" | "setOrvletSessionArchived" | "readOrvletUsageStats" | "importOrvletTaskBundle"> & { deleteOrvletSession?: (options: { env?: NodeJS.ProcessEnv; sessionId: string }) => Promise<{ sessionIds: string[] }> };

export function createTaskCommandDeps(input: {
  deps: Pick<RunDependencies, "env" | "cwd">;
  interactive: boolean;
  currentSessionId: () => string | undefined;
  bootstrap?: () => Promise<TaskCommandBootstrap>;
}): Pick<CommandCenterDeps,
  "interactive" | "currentSessionId" | "workspaceDirectory" | "listTasks" | "setTaskArchived" | "deleteTask" |
  "currentTaskTitle" | "readUsageStats" | "writeExportFile" | "readImportFile" | "importTaskBundle" |
  "listCursorConversations" | "readCursorConversation"> {
  const bootstrap: () => Promise<TaskCommandBootstrap> = input.bootstrap ?? loadBootstrapModule;
  const env = input.deps.env ?? process.env;
  const directory = () => (input.deps.cwd ?? process.cwd)();
  const listTasks = async (options: CommandCenterTaskListOptions): Promise<CommandCenterTask[]> => {
    const api = await bootstrap();
    const scope = options.workspace?.trim();
    const read = (filter: { directory?: string; workspaceID?: string | null }) => api.listOrvletSessions({
      env, includeArchived: true, limit: 0, ...filter,
    });
    let sessions = options.all ? await read({}) : scope
      ? await read({ workspaceID: scope })
      : await read({ directory: directory(), workspaceID: null });
    // An identity is resolved before any status filtering; an archived remote task still owns it.
    if (!options.all && scope && sessions.length === 0) sessions = await read({ directory: scope, workspaceID: null });
    const tasks = sessions.map((session) => taskSchema.parse({
      id: session.id, title: session.title, directory: session.directory,
      workspaceIdentity: session.workspaceID?.trim() || undefined, parentId: session.parentID,
      archived: session.time.archived !== undefined, createdAt: session.time.created, updatedAt: session.time.updated,
    })).filter((task) => options.status === "all" || task.archived === (options.status === "archived"));
    return options.limit === 0 ? tasks : tasks.slice(0, options.limit ?? 100);
  };
  return {
    interactive: input.interactive,
    currentSessionId: input.currentSessionId,
    workspaceDirectory: directory,
    listTasks,
    deleteTask: async (sessionId) => {
      if (sessionId === input.currentSessionId()) throw new Error("Open another task before deleting this one.");
      const api = await bootstrap();
      if (!api.deleteOrvletSession) throw new Error("Task deletion is not available in this client.");
      const result = await api.deleteOrvletSession({ env, sessionId });
      z.object({ sessionIds: z.array(z.string()) }).parse(result);
    },
    setTaskArchived: async (sessionId, archived) => {
      if (archived && sessionId === input.currentSessionId()) throw new Error("Open another task before archiving this one.");
      await (await bootstrap()).setOrvletSessionArchived({ env, sessionId, archived });
    },
    currentTaskTitle: async () => {
      const sessionId = input.currentSessionId();
      return sessionId ? (await (await bootstrap()).readOrvletSession({ env, sessionId }))?.title : undefined;
    },
    readUsageStats: async (range) => await (await bootstrap()).readOrvletUsageStats({
      env, range, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    }),
    writeExportFile: writeTaskCommandFile,
    readImportFile: (path) => readTaskCommandFile(path, directory()),
    listCursorConversations: () => readCursorConversationList({ homeDirectory: env.HOME?.trim() || undefined }),
    readCursorConversation: (id) => readCursorConversationById(id, { homeDirectory: env.HOME?.trim() || undefined }),
    importTaskBundle: async (bundle, fileName, cursorSource) => await (await bootstrap()).importOrvletTaskBundle({
      env, directory: directory(), bundle, fileName,
      ...(cursorSource ? { cursorSource: { ...cursorSource, owner: resolve(env.HOME?.trim() || homedir()) } } : {}),
    }),
  };
}
