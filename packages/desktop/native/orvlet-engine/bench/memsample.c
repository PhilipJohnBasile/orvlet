// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// One JSON line per interval: a process's physical footprint (current and lifetime peak) and
// resident size, plus system VM counters (free, wired, compressed pages, page-ins, swap-outs).
// Used by bench/qual-bench.mjs; reads only local kernel counters.
//
//   clang -O2 -o memsample memsample.c && ./memsample <pid> [interval-ms]
#include <libproc.h>
#include <mach/mach.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>
#include <sys/sysctl.h>
#include <sys/time.h>
#include <unistd.h>

int main(int argc, char **argv) {
  if (argc < 2) { fprintf(stderr, "usage: memsample <pid> [interval-ms]\n"); return 2; }
  int pid = atoi(argv[1]);
  int interval = argc > 2 ? atoi(argv[2]) : 1000;
  vm_size_t page = 0;
  host_page_size(mach_host_self(), &page);
  setvbuf(stdout, NULL, _IOLBF, 0);
  for (;;) {
    struct timeval now;
    gettimeofday(&now, NULL);
    double t = now.tv_sec + now.tv_usec / 1e6;
    struct rusage_info_v4 usage;
    int alive = proc_pid_rusage(pid, RUSAGE_INFO_V4, (rusage_info_t *)&usage) == 0;
    vm_statistics64_data_t vm;
    mach_msg_type_number_t count = HOST_VM_INFO64_COUNT;
    host_statistics64(mach_host_self(), HOST_VM_INFO64, (host_info64_t)&vm, &count);
    struct xsw_usage swap = {0};
    size_t swapSize = sizeof(swap);
    sysctlbyname("vm.swapusage", &swap, &swapSize, NULL, 0);
    printf("{\"swapUsed\":%llu,\"t\":%.3f,\"alive\":%d,\"footprint\":%llu,\"peakFootprint\":%llu,\"resident\":%llu,"
           "\"free\":%llu,\"wired\":%llu,\"active\":%llu,\"inactive\":%llu,\"compressed\":%llu,"
           "\"pageins\":%llu,\"swapouts\":%llu}\n",
           (unsigned long long)swap.xsu_used, t, alive, alive ? usage.ri_phys_footprint : 0, alive ? usage.ri_lifetime_max_phys_footprint : 0,
           alive ? usage.ri_resident_size : 0, (unsigned long long)vm.free_count * page,
           (unsigned long long)vm.wire_count * page, (unsigned long long)vm.active_count * page,
           (unsigned long long)vm.inactive_count * page,
           (unsigned long long)vm.compressor_page_count * page, (unsigned long long)vm.pageins,
           (unsigned long long)vm.swapouts);
    usleep(interval * 1000);
  }
}
