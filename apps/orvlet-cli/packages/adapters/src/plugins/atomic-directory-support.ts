import { basename, dirname, join } from "node:path";

export interface DroppedSymlink {
  path: string;
  reason: "dangling" | "outside";
}

export function getAtomicRecoveryPaths(targetPath: string): {
  backupPath: string;
  transactionPath: string;
} {
  const parent = dirname(targetPath);
  const name = basename(targetPath);
  return {
    backupPath: join(parent, `.${name}.backup`),
    transactionPath: join(parent, `.${name}.transaction.json`),
  };
}
