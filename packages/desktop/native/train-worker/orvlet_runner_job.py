# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Runner-side supervisor of one training job on a user-owned SSH runner (row 1562,
specs/runner-training-jobs-row-1562.md).

Orvlet uploads this file with the job's program and runs it with the runner's own Python. It uses the
standard library only and works on Linux and macOS. It never reaches the network and only touches the
job folder it is given.

Commands (each prints one line or one JSON object on stdout):

``start <job folder>``     starts the supervisor detached from the SSH session (exactly once per folder)
``status <job folder>``    the status record, the end of the progress stream and of stderr
``cancel <job folder>``    asks a running job to stop; the supervisor stops it and records ``cancelled``
``verify <job folder>``    checks every uploaded file against ``inputs.json`` (relative name -> SHA-256, bytes)
``remove <job folder>``    deletes a job folder that is not running

The job folder holds ``job.json`` (argv, environment, limits), ``inputs/``, ``program/`` and
``outputs/``. While running, the training process's stdout goes to ``progress.jsonl`` and stderr to
``stderr.log``. When it ends, ``manifest.json`` lists every regular file under ``outputs/`` with its
size and SHA-256, and ``status.json`` records the outcome: ``succeeded``, ``failed``, ``cancelled``,
``timed-out`` (wall-clock limit) or ``cpu-limit`` (CPU-time limit).
"""

import hashlib
import json
import os
import resource
import signal
import stat as stat_module
import subprocess
import sys
import time

VERSION = 1
POLL_SECONDS = 0.5
KILL_AFTER_TERM_SECONDS = 10
TAIL_LINES = 20
TAIL_BYTES = 64 * 1024
TERMINAL = ("succeeded", "failed", "cancelled", "timed-out", "cpu-limit")


def now_ms():
    return int(time.time() * 1000)


def write_json(path, value):
    temporary = path + ".partial"
    with open(temporary, "w", encoding="utf-8") as handle:
        json.dump(value, handle, separators=(",", ":"), sort_keys=True)
        handle.write("\n")
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temporary, path)


def read_json(path):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, ValueError):
        return None


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def alive(pid):
    if not isinstance(pid, int) or pid <= 1:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def tail_lines(path, lines, max_bytes=TAIL_BYTES):
    try:
        with open(path, "rb") as handle:
            handle.seek(0, os.SEEK_END)
            size = handle.tell()
            handle.seek(max(0, size - max_bytes))
            data = handle.read()
    except OSError:
        return []
    text = data.decode("utf-8", errors="replace").splitlines()
    if size > max_bytes and text:
        text = text[1:]
    return text[-lines:]


def manifest_of(outputs):
    """Every regular file under ``outputs`` (relative POSIX names); links and other kinds are refused."""
    files, refused = [], []
    for root, directories, names in os.walk(outputs, followlinks=False):
        directories.sort()
        for name in sorted(names) + [d for d in directories if os.path.islink(os.path.join(root, d))]:
            path = os.path.join(root, name)
            relative = os.path.relpath(path, outputs).replace(os.sep, "/")
            info = os.lstat(path)
            if not stat_module.S_ISREG(info.st_mode):
                refused.append(relative)
                continue
            files.append({"name": relative, "bytes": info.st_size, "sha256": sha256_file(path)})
    return {"version": VERSION, "files": files, "refused": refused}


def supervise(folder):
    job = read_json(os.path.join(folder, "job.json"))
    status_path = os.path.join(folder, "status.json")
    if not isinstance(job, dict) or not isinstance(job.get("argv"), list) or not job["argv"]:
        write_json(status_path, {"version": VERSION, "state": "failed", "reason": "job.json is missing or invalid", "endedAt": now_ms()})
        return
    max_seconds = float(job["maxSeconds"])
    max_cpu = int(job["maxCpuSeconds"]) if job.get("maxCpuSeconds") else None
    grace = float(job.get("stopGraceSeconds", 60))
    stdin_stop = bool(job.get("stdinStop", False))
    replace = {"{job}": folder, "{python}": sys.executable}

    def expand(value):
        for key, replacement in replace.items():
            value = value.replace(key, replacement)
        return value

    argv = [expand(str(part)) for part in job["argv"]]
    env = dict(os.environ)
    for key, value in (job.get("env") or {}).items():
        env[str(key)] = expand(str(value))
    os.makedirs(os.path.join(folder, "outputs"), exist_ok=True)

    def limits():
        if max_cpu:
            resource.setrlimit(resource.RLIMIT_CPU, (max_cpu, max_cpu + 30))

    started = now_ms()
    progress = open(os.path.join(folder, "progress.jsonl"), "ab")
    errors = open(os.path.join(folder, "stderr.log"), "ab")
    try:
        child = subprocess.Popen(
            argv,
            cwd=folder,
            env=env,
            stdin=subprocess.PIPE,
            stdout=progress,
            stderr=errors,
            preexec_fn=limits,
            start_new_session=True,
        )
    except OSError as error:
        write_json(status_path, {"version": VERSION, "state": "failed", "reason": "could not start: %s" % error, "startedAt": started, "endedAt": now_ms()})
        return
    deadline = started + int(max_seconds * 1000)
    record = {"version": VERSION, "state": "running", "pid": os.getpid(), "childPid": child.pid, "startedAt": started, "deadlineAt": deadline, "maxCpuSeconds": max_cpu}
    write_json(status_path, record)
    reason, stop_at, termed_at = None, None, None

    def group_signal(sig):
        try:
            os.killpg(child.pid, sig)
        except (ProcessLookupError, PermissionError):
            pass

    def begin_stop(why):
        nonlocal reason, stop_at
        reason, stop_at = why, time.time()
        if stdin_stop and child.stdin:
            try:
                child.stdin.write(b"stop\n")
                child.stdin.flush()
                return
            except OSError:
                pass
        group_signal(signal.SIGTERM)

    signal.signal(signal.SIGTERM, lambda *_: begin_stop("cancelled") if reason is None else None)
    while True:
        code = child.poll()
        if code is not None:
            break
        if reason is None:
            if os.path.exists(os.path.join(folder, "cancel-request")):
                begin_stop("cancelled")
            elif now_ms() > deadline:
                begin_stop("timed-out")
        elif termed_at is None and time.time() - stop_at > grace:
            termed_at = time.time()
            group_signal(signal.SIGTERM)
        elif termed_at is not None and time.time() - termed_at > KILL_AFTER_TERM_SECONDS:
            group_signal(signal.SIGKILL)
        time.sleep(POLL_SECONDS)
    # Anything the training process left behind in its group ends with it.
    group_signal(signal.SIGKILL)
    usage = resource.getrusage(resource.RUSAGE_CHILDREN)
    cpu_seconds = round(usage.ru_utime + usage.ru_stime, 3)
    if reason:
        state = reason
    elif code == 0:
        state = "succeeded"
    elif max_cpu and (code == -signal.SIGXCPU or (code == -signal.SIGKILL and cpu_seconds >= max_cpu)):
        state = "cpu-limit"
    else:
        state = "failed"
    manifest = manifest_of(os.path.join(folder, "outputs"))
    write_json(os.path.join(folder, "manifest.json"), manifest)
    ended = now_ms()
    record.update(
        {
            "state": state,
            "exitCode": code if code is not None and code >= 0 else None,
            "signal": -code if code is not None and code < 0 else None,
            "endedAt": ended,
            "wallSeconds": round((ended - started) / 1000, 3),
            "cpuSeconds": cpu_seconds,
            "manifestSHA256": sha256_file(os.path.join(folder, "manifest.json")),
        }
    )
    write_json(status_path, record)


def start(folder):
    if not os.path.isfile(os.path.join(folder, "job.json")):
        print("missing-job")
        return 2
    try:
        os.mkdir(os.path.join(folder, "start.lock"))
    except FileExistsError:
        # A second start of the same job (a retry or a duplicate request) starts nothing.
        print("already-started")
        return 3
    if os.fork() > 0:
        status_path = os.path.join(folder, "status.json")
        for _ in range(200):
            record = read_json(status_path)
            if record and record.get("state"):
                print("started %s" % record.get("pid", ""))
                return 0
            time.sleep(0.05)
        print("started-unconfirmed")
        return 4
    os.setsid()
    if os.fork() > 0:
        os._exit(0)
    devnull = os.open(os.devnull, os.O_RDWR)
    for descriptor in (0, 1, 2):
        os.dup2(devnull, descriptor)
    try:
        supervise(folder)
    finally:
        os._exit(0)


def status(folder):
    if not os.path.isdir(folder):
        print(json.dumps({"state": "missing"}))
        return 0
    record = read_json(os.path.join(folder, "status.json"))
    if record is None:
        record = {"state": "starting" if os.path.isdir(os.path.join(folder, "start.lock")) else "prepared"}
    elif record.get("state") == "running" and not alive(record.get("pid")):
        # The supervisor is gone without an outcome (for example the runner restarted).
        record["state"] = "lost"
    record["progressTail"] = tail_lines(os.path.join(folder, "progress.jsonl"), TAIL_LINES)
    record["stderrTail"] = "\n".join(tail_lines(os.path.join(folder, "stderr.log"), TAIL_LINES))[-4000:]
    record["cancelRequested"] = os.path.exists(os.path.join(folder, "cancel-request"))
    print(json.dumps(record, separators=(",", ":"), sort_keys=True))
    return 0


def cancel(folder):
    record = read_json(os.path.join(folder, "status.json"))
    if not record or record.get("state") in TERMINAL or not alive(record.get("pid")):
        print("not-running")
        return 0
    with open(os.path.join(folder, "cancel-request"), "w", encoding="utf-8") as handle:
        handle.write("%d\n" % now_ms())
    print("cancel-requested")
    return 0


def verify(folder):
    expected = read_json(os.path.join(folder, "inputs.json")) or {}
    problems = []
    for name, item in sorted(expected.get("files", {}).items()):
        if name.startswith("/") or ".." in name.split("/"):
            problems.append({"name": name, "problem": "unsafe-name"})
            continue
        path = os.path.join(folder, name)
        if os.path.islink(path) or not os.path.isfile(path):
            problems.append({"name": name, "problem": "missing"})
            continue
        size = os.path.getsize(path)
        digest = sha256_file(path)
        if size != item.get("bytes") or digest != item.get("sha256"):
            problems.append({"name": name, "problem": "digest", "bytes": size, "sha256": digest})
    print(json.dumps({"ok": not problems, "problems": problems}, separators=(",", ":")))
    return 0


def remove(folder):
    record = read_json(os.path.join(folder, "status.json"))
    if record and record.get("state") == "running" and alive(record.get("pid")):
        print("running")
        return 3
    import shutil

    shutil.rmtree(folder, ignore_errors=True)
    print("removed")
    return 0


def main(argv):
    if len(argv) != 2 or argv[0] not in ("start", "status", "cancel", "verify", "remove"):
        sys.stderr.write("usage: orvlet_runner_job.py start|status|cancel|verify|remove <job folder>\n")
        return 2
    folder = os.path.abspath(os.path.expanduser(argv[1]))
    return {"start": start, "status": status, "cancel": cancel, "verify": verify, "remove": remove}[argv[0]](folder)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
