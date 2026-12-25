// Share project (specs/project-share-members-row1478.md, "Starting" and "Members and roles"): before
// sharing, the scope (conversations, files, instructions and pinned knowledge), address and port;
// while sharing, the invitation, the members with their roles and Remove, the shared scope with each
// member's branches, New code and Stop sharing. Main owns every piece of state shown here.
import { useEffect, useMemo, useState } from "react";
import {
  COLLAB_CERTIFICATE_NOTICE,
  PROJECT_SHARE_DEFAULT_PORT,
  PROJECT_SHARE_MAX_FILES,
  PROJECT_SHARE_MAX_MEMBERS,
  PROJECT_SHARE_MAX_TASKS,
  normalizeProjectSharePath,
  type ProjectShareRole,
  type ProjectShareState,
  type RemoteControlInterfaceOption,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { useWorkspaceSessionsIndexItems } from "@/v4/useWorkspaceSessionsIndexItems.js";
import { buildProjectShareFiles } from "@/project-share/projectShareDecisions.js";
import { useProjectShareStore, type ProjectShareScope } from "@/project-share/projectShareStore.js";

const KIND_LABEL: Record<RemoteControlInterfaceOption["kind"], string> = {
  lan: "Local network",
  tailscale: "Tailscale",
  netbird: "NetBird",
  loopback: "This Mac only",
  address: "Address",
};

const ROLE_LABEL: Record<ProjectShareRole, { short: string; long: string }> = {
  read: { short: "Read", long: "Reads what you shared" },
  chat: { short: "Chat", long: "Also messages and branches shared conversations" },
  edit: { short: "Edit", long: "Also edits shared files and AGENTS.md" },
};

function copy(text: string, what: string) {
  void navigator.clipboard
    .writeText(text)
    .then(() => toast(`${what} copied.`))
    .catch(() => toast(`${what} could not be copied.`, { variant: "warning" }));
}

export function ProjectShareDialog({ target }: { target: ProjectShareScope }) {
  const platform = useOptionalPlatform();
  const knowledge = useOptionalBaseWorkspaceServices()?.projectKnowledgeService ?? null;
  const roleBudget = useOptionalBaseWorkspaceServices()?.roleBudgetService ?? null;
  const state = useProjectShareStore((store) => store.state);
  // People of this Mac's roles, for linking a member to the person whose role and budget they use.
  const [people, setPeople] = useState<Array<{ id: string; name: string }> | null>(null);
  const memberCount = state?.session?.members.length ?? 0;
  useEffect(() => {
    if (!roleBudget || memberCount === 0) return;
    let live = true;
    void roleBudget
      .getReview()
      .then((review) => {
        if (live) setPeople(review.people.filter((person) => !person.isOwner).map((person) => ({ id: person.id, name: person.name })));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [roleBudget, memberCount]);
  const { closeDialog, setScope, setState } = useProjectShareStore.getState();
  const indexScopes = useMemo(
    () => [{ workspacePath: target.workspacePath, ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}) }],
    [target.workspaceIdentity, target.workspacePath],
  );
  const { items } = useWorkspaceSessionsIndexItems(indexScopes);
  const [selected, setSelected] = useState<string[]>(target.activeTaskId ? [target.activeTaskId] : []);
  const [fileText, setFileText] = useState("");
  const [includeInstructions, setIncludeInstructions] = useState(true);
  const [pinnedPaths, setPinnedPaths] = useState<string[]>([]);
  const [address, setAddress] = useState<string | null>(null);
  const [port, setPort] = useState(String(PROJECT_SHARE_DEFAULT_PORT));
  const [busy, setBusy] = useState(false);
  const session = state?.session ?? null;
  const key = target.workspaceIdentity?.trim() || target.workspacePath;
  const sharingThis = session?.workspaceKey === key;
  const interfaces = state?.interfaces ?? [];
  const selectedAddress = address ?? interfaces[0]?.address ?? null;
  const files = fileText.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const badFiles = files.filter((path) => normalizeProjectSharePath(path) === null);

  useEffect(() => {
    if (!knowledge) return;
    void knowledge
      .getProjectKnowledge({ workspacePath: target.workspacePath, ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}) })
      .then((view) => setPinnedPaths(view.pinnedPaths))
      .catch(() => setPinnedPaths([]));
  }, [knowledge, target.workspaceIdentity, target.workspacePath]);

  const run = async (label: string, action: () => Promise<ProjectShareState> | undefined) => {
    setBusy(true);
    try {
      const next = await action();
      if (next) setState(next);
    } catch (error) {
      logger.warn(`[project-share] ${label} failed`, { error: String(error) });
      toast(`${label} failed.`, { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  const start = () => {
    const portNumber = Number(port);
    if (!selectedAddress || !Number.isInteger(portNumber) || portNumber < 1024 || portNumber > 65_535) {
      toast("Choose an address and a port from 1024 to 65535.", { variant: "warning" });
      return;
    }
    if (badFiles.length > 0 || files.length > PROJECT_SHARE_MAX_FILES) {
      toast(`List at most ${PROJECT_SHARE_MAX_FILES} project-relative paths, one per line.`, { variant: "warning" });
      return;
    }
    const tasks = items
      .filter((item) => selected.includes(item.taskId))
      .slice(0, PROJECT_SHARE_MAX_TASKS)
      .map((item) => ({ id: item.taskId, title: (item.title || "Untitled task").slice(0, 200) }));
    setScope(target);
    void run("Start sharing", () =>
      platform?.startProjectShare?.({
        workspaceKey: key,
        projectName: target.projectName.slice(0, 200),
        tasks,
        files: buildProjectShareFiles({ files, includeInstructions, pinnedPaths }),
        address: selectedAddress,
        port: portNumber,
      }),
    );
  };

  const toggleTask = (taskId: string, checked: boolean) =>
    setSelected((current) =>
      checked ? (current.length >= PROJECT_SHARE_MAX_TASKS ? current : [...current, taskId]) : current.filter((id) => id !== taskId),
    );

  return (
    <Dialog open onOpenChange={(open) => (!open ? closeDialog() : undefined)}>
      <DialogContent className="gap-4 sm:max-w-lg" data-testid="project-share-dialog">
        <DialogHeader>
          <DialogTitle>{`Share ${target.projectName || "this project"}`}</DialogTitle>
          <DialogDescription>
            Up to four people on your network can see only the conversations and files you choose. Roles decide
            who can message, branch or edit. Your other tasks, other projects and your memory stay on this Mac.
          </DialogDescription>
        </DialogHeader>
        {state?.error ? <p className="rounded-md bg-warning/10 px-3 py-2 text-ui-sm text-foreground">{state.error}</p> : null}

        {!session ? (
          <div className="flex flex-col gap-3">
            {state?.endedReason ? <p className="text-ui-sm text-foreground-subtle">{state.endedReason}</p> : null}
            <div>
              <div className="text-ui-sm text-foreground-subtle">{`Conversations (at most ${PROJECT_SHARE_MAX_TASKS})`}</div>
              <ul className="mt-1 flex max-h-40 flex-col gap-1 overflow-y-auto" data-testid="project-share-task-list">
                {items.length === 0 ? <li className="text-ui-sm text-foreground-subtlest">This project has no tasks yet.</li> : null}
                {items.map((item) => (
                  <li key={item.taskId} className="flex items-center gap-2">
                    <Checkbox
                      checked={selected.includes(item.taskId)}
                      aria-label={`Share ${item.title || "Untitled task"}`}
                      data-testid="project-share-task"
                      onCheckedChange={(checked) => toggleTask(item.taskId, checked === true)}
                    />
                    <span className="min-w-0 flex-1 truncate text-ui-base text-foreground">{item.title || "Untitled task"}</span>
                  </li>
                ))}
              </ul>
            </div>
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              {`Files (project-relative paths, one per line, at most ${PROJECT_SHARE_MAX_FILES})`}
              <textarea
                value={fileText}
                onChange={(event) => setFileText(event.currentTarget.value)}
                className="min-h-16 rounded-md border border-border bg-card p-2 font-mono text-ui-sm text-foreground"
                aria-label="Files to share"
                data-testid="project-share-files"
              />
              {badFiles.length > 0 ? <span className="text-ui-sm text-foreground">{`Not a project-relative path: ${badFiles[0]}`}</span> : null}
            </label>
            <label className="flex items-center justify-between gap-2 text-ui-base text-foreground">
              {`Project instructions and pinned knowledge (AGENTS.md${pinnedPaths.length ? ` and ${pinnedPaths.length} pinned files` : ""})`}
              <Switch checked={includeInstructions} onCheckedChange={setIncludeInstructions} aria-label="Share project instructions and pinned knowledge" />
            </label>
            <div className="flex gap-3">
              <label className="flex min-w-0 flex-1 flex-col gap-1 text-ui-sm text-foreground-subtle">
                Network
                <Select value={selectedAddress ?? ""} disabled={busy || interfaces.length === 0} onValueChange={setAddress}>
                  <SelectTrigger size="lg" className="w-full min-w-0 justify-between" aria-label="Network address" data-testid="project-share-address">
                    <SelectValue placeholder="No usable address" />
                  </SelectTrigger>
                  <SelectContent>
                    {interfaces.map((option) => (
                      <SelectItem key={option.address} value={option.address}>
                        {`${KIND_LABEL[option.kind]}: ${option.address} (${option.interfaceName})`}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>
              <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
                Port
                <Input inputMode="numeric" value={port} aria-label="Port" onChange={(event) => setPort(event.currentTarget.value.replace(/\D/gu, "").slice(0, 5))} className="max-w-28 font-mono" />
              </label>
            </div>
          </div>
        ) : !sharingThis ? (
          <p className="text-ui-base text-foreground">{`Another project is being shared (${session.projectName}). Stop sharing it to share this one.`}</p>
        ) : (
          <div className="flex flex-col gap-3" data-testid="project-share-session">
            <div className="rounded-md border border-border p-3">
              <div className="text-ui-sm text-foreground-subtle">Address to open</div>
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate font-mono text-ui-base" data-testid="project-share-url">{session.url}</span>
                <Button variant="outline" size="sm" onClick={() => copy(session.url, "Address")}>Copy</Button>
              </div>
              {session.pairing ? (
                <div className="mt-2">
                  <div className="text-ui-sm text-foreground-subtle">Code (single use)</div>
                  <span className="font-mono text-ui-xl tracking-widest" data-testid="project-share-code">{session.pairing.code}</span>
                </div>
              ) : (
                <p className="mt-2 text-ui-sm text-foreground-subtle">
                  {session.members.length >= PROJECT_SHARE_MAX_MEMBERS ? "The project share is full." : "Create a new code to invite someone."}
                </p>
              )}
              {session.invitation ? (
                <div className="mt-2 flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate font-mono text-ui-xs" data-testid="project-share-invitation">{session.invitation}</span>
                  <Button variant="outline" size="sm" onClick={() => copy(session.invitation ?? "", "Invitation")}>Copy</Button>
                </div>
              ) : null}
              <div className="mt-2 text-ui-sm text-foreground-subtle">Certificate fingerprint (SHA-256)</div>
              <div className="font-mono text-ui-xs break-all text-foreground-subtle">{session.fingerprint}</div>
              <p className="mt-1 text-ui-sm text-foreground-subtle">{COLLAB_CERTIFICATE_NOTICE}</p>
            </div>
            <div>
              <div className="text-ui-base text-foreground">{`Members (${session.members.length} of ${PROJECT_SHARE_MAX_MEMBERS})`}</div>
              {session.members.length === 0 ? <p className="mt-1 text-ui-sm text-foreground-subtlest">Nobody has joined yet.</p> : null}
              <ul className="mt-2 flex flex-col gap-2" data-testid="project-share-members">
                {session.members.map((member) => (
                  <li key={member.id} className="flex items-center justify-between gap-3" data-testid="project-share-member">
                    <span className="min-w-0 flex-1 truncate text-ui-base text-foreground">{member.name}</span>
                    <div className="flex items-center gap-0.5" role="group" aria-label={`Role of ${member.name}`}>
                      {(Object.keys(ROLE_LABEL) as ProjectShareRole[]).map((role) => (
                        <Button
                          key={role}
                          size="xs"
                          variant={member.role === role ? "secondary" : "ghost"}
                          aria-pressed={member.role === role}
                          aria-label={`Give ${member.name} the ${role} role`}
                          title={ROLE_LABEL[role].long}
                          disabled={busy}
                          onClick={() => void run("Changing the role", () => platform?.setProjectShareRole?.(member.id, role))}
                        >
                          {ROLE_LABEL[role].short}
                        </Button>
                      ))}
                    </div>
                    {people && platform?.setProjectShareMemberPerson ? (
                      <Select value={toSelectValue(member.personId ?? "")} disabled={busy} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); void run("Linking the member", () => platform.setProjectShareMemberPerson!(member.id, nextValue || null)); }}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label={`Person in this Mac's roles for ${member.name}`} title="Link to a person in Roles and budgets: their messages then use that person's role and run budget." data-testid="project-share-member-person">
<SelectValue />
</SelectTrigger>
<SelectContent>
                        <SelectItem value={SELECT_EMPTY_VALUE}>No person</SelectItem>
                        {people.map((person) => (
                          <SelectItem value={person.id} key={person.id}>
                            {person.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
</Select>
                    ) : null}
                    <Button variant="outline" size="sm" disabled={busy} aria-label={`Remove ${member.name}`} onClick={() => void run("Removing the member", () => platform?.removeProjectShareMember?.(member.id))}>
                      Remove
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
            <div>
              <div className="text-ui-sm text-foreground-subtle">Shared</div>
              <ul className="mt-1 flex max-h-40 flex-col gap-1 overflow-y-auto text-ui-sm text-foreground" data-testid="project-share-scope">
                {session.tasks.map((task) => (
                  <li key={task.id}>
                    {task.branchOf
                      ? `Branch for ${session.members.find((member) => member.id === task.ownerId)?.name ?? "a member who left"}: ${task.title}`
                      : `Conversation: ${task.title}`}
                    {task.unavailable ? " (cannot be read)" : ""}
                  </li>
                ))}
                {session.files.map((file) => (
                  <li key={file.path} className="font-mono">{`${file.path}${file.kind === "file" ? "" : ` (${file.kind})`}`}</li>
                ))}
              </ul>
            </div>
          </div>
        )}

        <DialogFooter>
          {!session ? (
            <Button disabled={busy || !selectedAddress || !platform?.startProjectShare} onClick={start} data-testid="project-share-start">
              {state?.starting ? "Starting…" : "Start sharing"}
            </Button>
          ) : (
            <>
              {sharingThis && session.members.length < PROJECT_SHARE_MAX_MEMBERS ? (
                <Button variant="outline" disabled={busy} onClick={() => void run("Creating a new code", () => platform?.renewProjectShareCode?.())}>New code</Button>
              ) : null}
              <Button variant="destructive" disabled={busy} data-testid="project-share-stop" onClick={() => void run("Stop sharing", () => platform?.stopProjectShare?.())}>
                Stop sharing
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
