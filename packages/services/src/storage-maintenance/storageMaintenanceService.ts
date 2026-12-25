// The RPC side of storage maintenance (specs/storage-maintenance.md): adds the database report and the
// compaction action to the Host's task output service. The Host's own databases are open in this process,
// so compactDatabase (shared check) refuses a database any process has open rather than swapped underneath its connection.
import { compactDatabase, findDatabases, reportStorage } from "@orvlet/shared/storage-maintenance";
import type { StorageDatabaseInfo } from "@orvlet/shared/storage-maintenance";
import type { CompactionOutcome } from "@orvlet/shared/storage-maintenance";
import type { ITaskOutputService } from "../task-outputs/taskOutputs.js";

export type { StorageDatabaseInfo, CompactionOutcome };

export function withStorageMaintenance<T extends ITaskOutputService>(
  service: T,
  dataRoot: () => string,
): T & Required<Pick<ITaskOutputService, "listStorageDatabases" | "compactStorageDatabase">> {
  return Object.assign(service, {
    listStorageDatabases: async () => {
      const root = dataRoot();
      return { dataRoot: root, databases: reportStorage(root) };
    },
    compactStorageDatabase: async (params: { path: string }): Promise<CompactionOutcome> => {
      const known = findDatabases(dataRoot());
      if (!known.includes(params.path)) {
        return { status: "refused", path: params.path, message: "That file is not one of the listed Orvlet databases.", beforeBytes: 0 };
      }
      return compactDatabase(params.path);
    },
  });
}
