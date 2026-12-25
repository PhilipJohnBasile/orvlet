// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The dialog for GitHub and push authentication problems (specs/git-auth-problem-dialog.md): Git's or gh's own output,
// copyable, with a Run in terminal action for the command that fixes it.
import { ClipboardCopyIcon, TerminalIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { GIT_AUTH_PROBLEM_TITLES, requestRunInTerminal, useGitAuthProblemStore } from "@/git-action-menu/gitAuthProblem.js";
import { getErrorMessage } from "@/lib/errorMessage.js";

export function GitAuthProblemDialog() {
  const { problem, close } = useGitAuthProblemStore();
  const copy = async () => {
    if (!problem) return;
    try {
      await navigator.clipboard.writeText(problem.output);
      toast("Copied the output.");
    } catch (error) {
      toast(`Could not copy: ${getErrorMessage(error)}`, { variant: "warning" });
    }
  };
  return (
    <Dialog open={problem !== null} onOpenChange={(next) => !next && close()}>
      <DialogContent className="max-w-lg gap-4" data-testid="git-auth-problem-dialog" data-kind={problem?.kind}>
        <DialogHeader>
          <DialogTitle>{problem ? GIT_AUTH_PROBLEM_TITLES[problem.kind] : ""}</DialogTitle>
          <DialogDescription>
            {problem?.kind === "gh-missing"
              ? "Install GitHub CLI (https://cli.github.com), or add a token in the Git pane."
              : "Orvlet never asks for or stores your password. Sign in in a terminal, then try again."}
          </DialogDescription>
        </DialogHeader>
        <Textarea readOnly rows={6} value={problem?.output ?? ""} className="font-mono text-ui-sm" data-testid="git-auth-problem-output" />
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={close} data-testid="git-auth-problem-close">
            Close
          </Button>
          <Button type="button" variant="outline" onClick={() => void copy()} data-testid="git-auth-problem-copy">
            <ClipboardCopyIcon />
            Copy
          </Button>
          {problem?.command ? (
            <Button
              type="button"
              onClick={() => {
                requestRunInTerminal(problem.command as string);
                close();
              }}
              data-testid="git-auth-problem-run"
            >
              <TerminalIcon />
              Run in terminal: <code className="ml-1">{problem.command}</code>
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
