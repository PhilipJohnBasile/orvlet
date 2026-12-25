#!/usr/bin/env python3
"""Runs a command on a pseudo-terminal and answers its "[y/N] " prompts from argv (each answer once, in order).
Usage: pty-answer.py <answer1,answer2,...> <command> [args...]. Prints the terminal transcript, exits with the command's status."""
import os, pty, select, sys

answers = sys.argv[1].split(",")
command = sys.argv[2:]
pid, fd = pty.fork()
if pid == 0:
    os.execv(command[0], command)
out = b""
answered = 0
while True:
    ready, _, _ = select.select([fd], [], [], 120)
    if not ready:
        os.kill(pid, 9)
        break
    try:
        chunk = os.read(fd, 4096)
    except OSError:
        break
    if not chunk:
        break
    out += chunk
    prompts = out.count(b"[y/N] ")
    if prompts > answered and answered < len(answers):
        os.write(fd, (answers[answered] + "\n").encode())
        answered = prompts
_, status = os.waitpid(pid, 0)
sys.stdout.write(out.decode("utf8", "replace"))
sys.exit(os.waitstatus_to_exitcode(status))
