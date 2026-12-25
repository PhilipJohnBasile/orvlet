#!/usr/bin/env node
import { listFinishingHistory, runFinishingJob, verifyFinishedExport } from "./job.js";
import type { FinishingOperationInput } from "./types.js";

const [command, ...rest] = process.argv.slice(2);
const flag = (name: string) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};

async function main(): Promise<number> {
  if (command === "finish") {
    const source = rest[0];
    const ops = flag("ops");
    if (!source || !ops) {
      console.error("usage: finish <source> --ops '<json array>' [--out <dir>] [--external <json route>]");
      return 2;
    }
    const external = flag("external");
    const result = await runFinishingJob({
      sourcePath: source,
      outputDir: flag("out"),
      operations: JSON.parse(ops) as FinishingOperationInput[],
      route: external ? JSON.parse(external) : { kind: "local" },
    });
    console.log(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }
  if (command === "verify" && rest[0]) {
    const r = await verifyFinishedExport(rest[0]);
    console.log(JSON.stringify({ status: r.status, detail: r.detail }));
    return r.status === "intact" ? 0 : 1;
  }
  if (command === "history" && rest[0]) {
    console.log(JSON.stringify(await listFinishingHistory(rest[0]), null, 2));
    return 0;
  }
  console.error("commands: finish | verify <manifest> | history <dir>");
  return 2;
}

process.exitCode = await main();
