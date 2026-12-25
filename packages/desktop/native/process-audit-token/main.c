// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Zero-dependency macOS helper for kernel TASK_AUDIT_TOKEN process identity and
// proc_signal_with_audittoken signaling (specs/process-lifecycle.md, row 3295).
// Compiled on demand into a temporary or build output path; never commit a binary.
#include <bsm/libbsm.h>
#include <dlfcn.h>
#include <errno.h>
#include <libproc.h>
#include <limits.h>
#include <mach/mach.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define ORVLET_TASK_AUDIT_TOKEN 15
#define ORVLET_AUDIT_WORDS 8
#define ORVLET_AUDIT_BYTES 32

static int parse_pid(const char *raw, pid_t *out_pid) {
    if (!raw || raw[0] == '\0' || raw[0] < '0' || raw[0] > '9') return 0;
    errno = 0;
    char *end = NULL;
    long parsed = strtol(raw, &end, 10);
    if (errno != 0 || !end || *end != '\0' || parsed <= 0 || parsed > INT_MAX) return 0;
    *out_pid = (pid_t)parsed;
    return 1;
}

static int hex_nibble(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
    if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
    return -1;
}

static int parse_hex_token(const char *hex, unsigned char out[ORVLET_AUDIT_BYTES]) {
    if (!hex || strlen(hex) != ORVLET_AUDIT_BYTES * 2) return 0;
    for (int i = 0; i < ORVLET_AUDIT_BYTES; i++) {
        int hi = hex_nibble(hex[i * 2]);
        int lo = hex_nibble(hex[i * 2 + 1]);
        if (hi < 0 || lo < 0) return 0;
        out[i] = (unsigned char)((hi << 4) | lo);
    }
    return 1;
}

static int read_token(pid_t pid) {
    mach_port_t self = mach_task_self();
    mach_port_t task = MACH_PORT_NULL;
    kern_return_t kr = task_name_for_pid(self, pid, &task);
    if (kr != KERN_SUCCESS || task == MACH_PORT_NULL) return 1;

    uint8_t buf[ORVLET_AUDIT_BYTES];
    memset(buf, 0, sizeof(buf));
    mach_msg_type_number_t count = ORVLET_AUDIT_WORDS;
    kr = task_info(task, ORVLET_TASK_AUDIT_TOKEN, (task_info_t)buf, &count);
    mach_port_deallocate(self, task);
    if (kr != KERN_SUCCESS || count != ORVLET_AUDIT_WORDS) return 1;

    uint32_t pid_word = 0;
    memcpy(&pid_word, buf + 20, sizeof(pid_word));
    if (pid_word != (uint32_t)pid) return 1;

    for (int i = 0; i < ORVLET_AUDIT_BYTES; i++) {
        printf("%02x", buf[i]);
    }
    printf("\n");
    return 0;
}

static int read_exec(pid_t pid) {
    char buf[PROC_PIDPATHINFO_MAXSIZE + 1];
    memset(buf, 0, sizeof(buf));
    int n = proc_pidpath(pid, buf, PROC_PIDPATHINFO_MAXSIZE);
    if (n <= 0 || n > PROC_PIDPATHINFO_MAXSIZE) return 1;
    buf[n] = '\0';
    printf("%s\n", buf);
    return 0;
}

static int read_ppid(pid_t pid) {
    struct proc_bsdshortinfo info;
    memset(&info, 0, sizeof(info));
    int n = proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, &info, (int)sizeof(info));
    if (n != (int)sizeof(info) || info.pbsi_pid != (uint32_t)pid) return 1;
    printf("%u\n", info.pbsi_ppid);
    return 0;
}

static int do_signal(const char *hex, const char *signame) {
    unsigned char token[ORVLET_AUDIT_BYTES];
    if (!parse_hex_token(hex, token)) return 1;

    int sig = 0;
    if (strcmp(signame, "SIGTERM") == 0) sig = SIGTERM;
    else if (strcmp(signame, "SIGKILL") == 0) sig = SIGKILL;
    else return 1;

    typedef int (*signal_fn)(const unsigned char *, int);
    signal_fn fn = (signal_fn)dlsym(RTLD_DEFAULT, "proc_signal_with_audittoken");
    if (!fn) {
        fprintf(stderr, "proc_signal_with_audittoken unavailable\n");
        return 1;
    }

    errno = 0;
    int r = fn(token, sig);
    if (r == 0 || r == ESRCH || (r == -1 && errno == ESRCH)) return 0;
    fprintf(stderr, "proc_signal_with_audittoken failed rc=%d errno=%d\n", r, errno);
    return 1;
}

int main(int argc, char **argv) {
    if (argc < 2) {
        fprintf(stderr, "usage: process-audit-token <read|exec|ppid|signal> ...\n");
        return 2;
    }
    pid_t pid = 0;
    if (strcmp(argv[1], "read") == 0 && argc == 3 && parse_pid(argv[2], &pid)) {
        return read_token(pid);
    }
    if (strcmp(argv[1], "exec") == 0 && argc == 3 && parse_pid(argv[2], &pid)) {
        return read_exec(pid);
    }
    if (strcmp(argv[1], "ppid") == 0 && argc == 3 && parse_pid(argv[2], &pid)) {
        return read_ppid(pid);
    }
    if (strcmp(argv[1], "signal") == 0 && argc == 4) {
        return do_signal(argv[2], argv[3]);
    }
    fprintf(stderr, "invalid arguments\n");
    return 2;
}
