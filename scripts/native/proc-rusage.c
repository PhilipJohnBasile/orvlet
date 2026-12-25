// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2002 (specs/agent-footprint-bench.md): cumulative per-process counters macOS exposes without
// privileges through proc_pid_rusage (unlike powermetrics / fs_usage, which need root).
//   proc-rusage <pid>...   one JSON object per readable pid; unreadable pids are skipped.
#include <libproc.h>
#include <stdio.h>
#include <stdlib.h>

int main(int argc, char **argv) {
  for (int i = 1; i < argc; i += 1) {
    int pid = atoi(argv[i]);
    struct rusage_info_v6 r;
    if (proc_pid_rusage(pid, RUSAGE_INFO_V6, (rusage_info_t *)&r) != 0) continue;
    printf("{\"pid\":%d,\"energyNj\":%llu,\"diskReadBytes\":%llu,\"diskWriteBytes\":%llu,\"physFootprintBytes\":%llu,\"instructions\":%llu,\"cycles\":%llu}\n",
      pid, r.ri_energy_nj, r.ri_diskio_bytesread, r.ri_diskio_byteswritten, r.ri_phys_footprint, r.ri_instructions, r.ri_cycles);
  }
  return 0;
}
