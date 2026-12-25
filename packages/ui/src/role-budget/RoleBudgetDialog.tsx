/* oxlint-disable eslint(max-lines) -- One review surface for the single policy owner: people, groups, grants, budgets, requests, reservations and the audit read the same review. */
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Roles and budgets (specs/role-budget-administration.md, row 1509): review each person's effective
// permissions and where they come from, workspace / group / person run budgets with what is used,
// requests with the people who may decide them, every reservation, and the audit with the value
// before and after each change. This window acts as the owner of this Mac; members act from their
// own devices. The Local Host owns the journal; this dialog only asks it.
import { useCallback, useEffect, useState } from "react";
import type { IRoleBudgetService, RoleBudgetOutcome, RoleBudgetReview, RoleBudgetScope } from "@orvlet/services";
import type { Role } from "@orvlet/shared/role-budget-policy";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  fromSelectValue,
  toSelectValue,
} from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { errorText } from "@/project-authoring/projectAuthoringRequests.js";

const ROLES: Role[] = ["viewer", "member", "admin", "owner"];

function scopeText(scope: RoleBudgetScope, name: (id: string) => string): string {
  if (scope.kind === "workspace") return "This Mac (workspace)";
  return scope.kind === "group" ? `Group ${scope.id}` : name(scope.id);
}

function parseScope(kind: string, id: string): RoleBudgetScope | null {
  if (kind === "workspace") return { kind: "workspace" };
  if (!id.trim()) return null;
  return kind === "group" ? { kind: "group", id: id.trim().toLowerCase() } : { kind: "user", id };
}

export function RoleBudgetDialog({ onClose }: { onClose: () => void }) {
  const service: IRoleBudgetService | null = useOptionalBaseWorkspaceServices()?.roleBudgetService ?? null;
  const [review, setReview] = useState<RoleBudgetReview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [personName, setPersonName] = useState("");
  const [membership, setMembership] = useState({ groupId: "", personId: "" });
  const [grant, setGrant] = useState({ subjectKind: "user", subjectId: "", scopeKind: "workspace", scopeId: "", role: "member" as Role });
  const [budget, setBudget] = useState({ scopeKind: "workspace", scopeId: "", limit: "" });
  const [reservation, setReservation] = useState("");

  const refresh = useCallback(async () => {
    if (!service) return;
    try {
      setReview(await service.getReview());
    } catch (loadError) {
      setError(errorText(loadError));
    }
  }, [service]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const act = async (operation: () => Promise<RoleBudgetOutcome>, done: string) => {
    setBusy(true);
    setError(null);
    try {
      const outcome = await operation();
      if (outcome.outcome === "denied") setError(`Denied: ${outcome.reason}`);
      else toast(done);
      await refresh();
    } catch (runError) {
      setError(errorText(runError));
    } finally {
      setBusy(false);
    }
  };

  const name = (id: string) => review?.people.find((person) => person.id === id)?.name ?? id;
  const people = review?.people ?? [];
  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent className="max-h-[88vh] max-w-5xl overflow-y-auto" data-testid="role-budget-dialog">
        <DialogHeader>
          <DialogTitle>Roles and budgets</DialogTitle>
          <DialogDescription>
            Who may do what on this Mac, the run budgets of this Mac, its groups and people, and every change with its value before and after. Budgets count the tokens your models reported; there are no accounts, credits or bills.
          </DialogDescription>
        </DialogHeader>
        {error ? (
          <p className="text-ui-sm text-destructive" role="alert" data-testid="role-budget-error">
            {error}
          </p>
        ) : null}
        {review ? (
          <div className="flex flex-col gap-5 text-ui-sm">
            <section className="flex flex-col gap-2" data-testid="role-budget-people">
              <h3 className="text-ui-md font-medium">Effective permissions</h3>
              <table>
                <thead>
                  <tr>
                    <th className="pr-3 text-left">Person</th>
                    <th className="pr-3 text-left">Groups</th>
                    <th className="pr-3 text-left">Roles and where they come from</th>
                    <th className="pr-3 text-left">Runs</th>
                    <th className="text-left">Budget left</th>
                  </tr>
                </thead>
                <tbody>
                  {people.map((person) => (
                    <tr key={person.id} data-testid="role-budget-person" data-person={person.name} data-may-run={person.mayStartRuns}>
                      <td className="pr-3 align-top">
                        {person.name}
                        {person.isOwner ? " (you)" : ""}
                      </td>
                      <td className="pr-3 align-top">{person.groups.join(", ") || "—"}</td>
                      <td className="pr-3 align-top">
                        {person.permissions.length
                          ? person.permissions.map((permission) => (
                              <div key={JSON.stringify(permission.scope)} data-testid="role-budget-permission">
                                {scopeText(permission.scope, name)}: <span className="font-medium">{permission.role}</span>{" "}
                                <span className="text-muted-foreground">
                                  ({permission.sources.map((source) => (source.via === "direct" ? `direct ${source.role}` : `${source.role} through group ${source.groupId}`)).join("; ")})
                                </span>
                              </div>
                            ))
                          : "No role"}
                      </td>
                      <td className="pr-3 align-top">{person.mayStartRuns ? "May start runs" : "Cannot start runs"}</td>
                      <td className="align-top">
                        {person.remaining.length ? person.remaining.map((entry) => <div key={JSON.stringify(entry.scope)}>{`${scopeText(entry.scope, name)}: ${entry.remaining.toLocaleString()} tokens`}</div>) : "Unlimited"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="flex gap-2">
                <Input className="w-48" placeholder="Name of a person" value={personName} onChange={(event) => setPersonName(event.target.value)} data-testid="role-budget-person-name" />
                <Button size="sm" variant="outline" disabled={busy || !personName.trim()} data-testid="role-budget-person-add" onClick={() => void act(async () => { const result = await service!.addPerson({ name: personName }); setPersonName(""); return result; }, "Person added.")}>
                  Add person
                </Button>
              </div>
            </section>

            <section className="flex flex-col gap-2">
              <h3 className="text-ui-md font-medium">Groups</h3>
              {review.groups.map((group) => (
                <div key={group.id} data-testid="role-budget-group" data-group={group.id}>
                  <span className="font-medium">{group.id}</span>: {group.members.map(name).join(", ") || "no members"}
                  {group.members.map((member) => (
                    <Button key={member} size="sm" variant="ghost" onClick={() => void act(() => service!.setGroupMembership({ groupId: group.id, personId: member, member: false }), "Removed from the group.")}>
                      {`Remove ${name(member)}`}
                    </Button>
                  ))}
                </div>
              ))}
              <div className="flex gap-2">
                <Input className="w-40" placeholder="Group" value={membership.groupId} onChange={(event) => setMembership({ ...membership, groupId: event.target.value })} data-testid="role-budget-group-id" />
                <Select value={toSelectValue(membership.personId)} onValueChange={(value) => setMembership({ ...membership, personId: fromSelectValue(value) })}>
                  <SelectTrigger data-testid="role-budget-group-person" aria-label="Person" className="justify-between">
                    <SelectValue placeholder="Person…" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={toSelectValue("")}>Person…</SelectItem>
                    {people.map((person) => (
                      <SelectItem key={person.id} value={person.id}>
                        {person.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button size="sm" variant="outline" disabled={busy || !membership.groupId.trim() || !membership.personId} data-testid="role-budget-group-add" onClick={() => void act(() => service!.setGroupMembership({ ...membership, member: true }), "Added to the group.")}>
                  Add to group
                </Button>
              </div>
            </section>

            <section className="flex flex-col gap-2">
              <h3 className="text-ui-md font-medium">Grants</h3>
              {review.grants.map((entry) => (
                <div key={entry.id} data-testid="role-budget-grant">
                  {entry.subject.kind === "group" ? `Group ${entry.subject.id}` : name(entry.subject.id)} · {entry.role} · {scopeText(entry.scope, name)}{" "}
                  {entry.subject.id === review.ownerId ? null : (
                    <Button size="sm" variant="ghost" data-testid="role-budget-revoke" onClick={() => void act(() => service!.revoke({ grantId: entry.id }), "Grant revoked.")}>
                      Revoke
                    </Button>
                  )}
                </div>
              ))}
              <div className="flex flex-wrap gap-2">
                <Select value={toSelectValue(grant.subjectKind)} onValueChange={(value) => setGrant({ ...grant, subjectKind: fromSelectValue(value) })}>
                  <SelectTrigger aria-label="Grant to" className="justify-between">
                    <SelectValue placeholder="Select a grant target" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="user">Person</SelectItem>
                    <SelectItem value="group">Group</SelectItem>
                  </SelectContent>
                </Select>
                {grant.subjectKind === "user" ? (
                  <Select value={toSelectValue(grant.subjectId)} onValueChange={(value) => setGrant({ ...grant, subjectId: fromSelectValue(value) })}>
                    <SelectTrigger data-testid="role-budget-grant-person" aria-label="Person" className="justify-between">
                      <SelectValue placeholder="Person…" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={toSelectValue("")}>Person…</SelectItem>
                      {people.filter((person) => !person.isOwner).map((person) => (
                        <SelectItem key={person.id} value={person.id}>
                          {person.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : (
                  <Input className="w-32" placeholder="Group" value={grant.subjectId} onChange={(event) => setGrant({ ...grant, subjectId: event.target.value })} data-testid="role-budget-grant-group" />
                )}
                <Select value={toSelectValue(grant.role)} onValueChange={(value) => setGrant({ ...grant, role: fromSelectValue(value) as Role })}>
                  <SelectTrigger data-testid="role-budget-grant-role" aria-label="Role" className="justify-between">
                    <SelectValue placeholder="Select a role" />
                  </SelectTrigger>
                  <SelectContent>
                    {ROLES.map((role) => (
                      <SelectItem key={role} value={role}>
                        {role}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <span className="self-center">in</span>
                <Select value={toSelectValue(grant.scopeKind)} onValueChange={(value) => setGrant({ ...grant, scopeKind: fromSelectValue(value) })}>
                  <SelectTrigger data-testid="role-budget-grant-scope" aria-label="Scope" className="justify-between">
                    <SelectValue placeholder="Select a scope" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="workspace">This Mac (workspace)</SelectItem>
                    <SelectItem value="group">A group</SelectItem>
                  </SelectContent>
                </Select>
                {grant.scopeKind === "group" ? <Input className="w-32" placeholder="Group" value={grant.scopeId} onChange={(event) => setGrant({ ...grant, scopeId: event.target.value })} data-testid="role-budget-grant-scope-id" /> : null}
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="role-budget-grant-add"
                  disabled={busy || !grant.subjectId.trim()}
                  onClick={() => {
                    const scope = parseScope(grant.scopeKind, grant.scopeId);
                    if (!scope) return;
                    void act(() => service!.grant({ subject: { kind: grant.subjectKind as "user" | "group", id: grant.subjectKind === "group" ? grant.subjectId.trim().toLowerCase() : grant.subjectId }, scope, role: grant.role }), "Role granted.");
                  }}
                >
                  Grant
                </Button>
              </div>
            </section>

            <section className="flex flex-col gap-2" data-testid="role-budget-budgets">
              <h3 className="text-ui-md font-medium">Run budgets</h3>
              <p className="text-muted-foreground">
                A relayed member's run reserves {review.runReservation.toLocaleString()} tokens when it starts and settles to the tokens the model reported when it ends. A workspace limit counts every person; a group limit counts its members.
              </p>
              {review.budgets.map((entry) => (
                <div key={JSON.stringify(entry.scope)} data-testid="role-budget-budget" data-scope={entry.scope.kind === "workspace" ? "workspace" : `${entry.scope.kind}:${entry.scope.id}`}>
                  {scopeText(entry.scope, name)}: {entry.used.toLocaleString()} of {entry.limit.toLocaleString()} tokens used, {entry.remaining.toLocaleString()} left{" "}
                  <Button size="sm" variant="ghost" onClick={() => void act(() => service!.setBudget({ scope: entry.scope, limit: null }), "Limit removed.")}>
                    Remove limit
                  </Button>
                </div>
              ))}
              <div className="flex flex-wrap gap-2">
                <Select value={toSelectValue(budget.scopeKind)} onValueChange={(value) => setBudget({ ...budget, scopeKind: fromSelectValue(value) })}>
                  <SelectTrigger data-testid="role-budget-budget-scope" aria-label="Budget scope" className="justify-between">
                    <SelectValue placeholder="Select a budget scope" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="workspace">This Mac (workspace)</SelectItem>
                    <SelectItem value="group">A group</SelectItem>
                    <SelectItem value="user">A person</SelectItem>
                  </SelectContent>
                </Select>
                {budget.scopeKind === "group" ? <Input className="w-32" placeholder="Group" value={budget.scopeId} onChange={(event) => setBudget({ ...budget, scopeId: event.target.value })} data-testid="role-budget-budget-group" /> : null}
                {budget.scopeKind === "user" ? (
                  <Select value={toSelectValue(budget.scopeId)} onValueChange={(value) => setBudget({ ...budget, scopeId: fromSelectValue(value) })}>
                    <SelectTrigger data-testid="role-budget-budget-person" aria-label="Person" className="justify-between">
                      <SelectValue placeholder="Person…" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={toSelectValue("")}>Person…</SelectItem>
                      {people.map((person) => (
                        <SelectItem key={person.id} value={person.id}>
                          {person.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : null}
                <Input className="w-32" inputMode="numeric" placeholder="Tokens" value={budget.limit} onChange={(event) => setBudget({ ...budget, limit: event.target.value })} data-testid="role-budget-budget-limit" />
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="role-budget-budget-set"
                  disabled={busy || !/^\d+$/u.test(budget.limit)}
                  onClick={() => {
                    const scope = parseScope(budget.scopeKind, budget.scopeId);
                    if (scope) void act(() => service!.setBudget({ scope, limit: Number(budget.limit) }), "Budget set.");
                  }}
                >
                  Set limit
                </Button>
                <Input className="w-28" inputMode="numeric" placeholder={String(review.runReservation)} value={reservation} onChange={(event) => setReservation(event.target.value)} data-testid="role-budget-reservation" />
                <Button size="sm" variant="outline" disabled={busy || !/^\d+$/u.test(reservation)} data-testid="role-budget-reservation-set" onClick={() => void act(() => service!.setRunReservation({ tokens: Number(reservation) }), "Run reservation set.")}>
                  Set run reservation
                </Button>
              </div>
            </section>

            <section className="flex flex-col gap-2" data-testid="role-budget-requests">
              <h3 className="text-ui-md font-medium">Requests</h3>
              {review.requests.length === 0 ? <p className="text-muted-foreground">No requests.</p> : null}
              {[...review.requests].reverse().map((request) => (
                <div key={request.id} data-testid="role-budget-request" data-status={request.status}>
                  {name(request.requesterId)} asks for {request.role} in {scopeText(request.scope, name)} · {request.status}
                  {request.status === "pending" ? <span className="text-muted-foreground"> · may be decided by {request.approvers.map(name).join(", ") || "nobody yet"}</span> : null}
                  {request.decidedBy ? <span className="text-muted-foreground"> · decided by {name(request.decidedBy)}</span> : null}
                  {request.status === "pending" && request.approvers.includes(review.ownerId) ? (
                    <>
                      <Button size="sm" variant="outline" data-testid="role-budget-approve" onClick={() => void act(() => service!.decideRequest({ requestId: request.id, approve: true }), "Approved.")}>
                        Approve
                      </Button>
                      <Button size="sm" variant="ghost" data-testid="role-budget-reject" onClick={() => void act(() => service!.decideRequest({ requestId: request.id, approve: false }), "Rejected.")}>
                        Reject
                      </Button>
                    </>
                  ) : null}
                </div>
              ))}
            </section>

            <section className="flex flex-col gap-1" data-testid="role-budget-reservations">
              <h3 className="text-ui-md font-medium">Runs</h3>
              {review.reservations.length === 0 ? <p className="text-muted-foreground">No member runs yet.</p> : null}
              {[...review.reservations].reverse().map((entry) => (
                <div key={entry.id} data-testid="role-budget-run" data-status={entry.status}>
                  {name(entry.userId)} · reserved {entry.amount.toLocaleString()} ·{" "}
                  {entry.status === "settled" ? `used ${entry.settledAmount?.toLocaleString()} tokens` : entry.status === "cancelled" ? "did not start" : "running or not yet settled"}
                  {entry.discrepancy ? <Badge variant="destructive">{`${entry.discrepancy.toLocaleString()} over the reservation`}</Badge> : null}
                  {entry.unresolved ? <Badge variant="destructive">Usage was not reported; the reservation stays counted</Badge> : null}
                </div>
              ))}
            </section>

            <section className="flex flex-col gap-1" data-testid="role-budget-audit">
              <h3 className="text-ui-md font-medium">Audit</h3>
              <p className="text-muted-foreground">Journal: {review.journalPath}</p>
              <table>
                <thead>
                  <tr>
                    <th className="pr-3 text-left">When</th>
                    <th className="pr-3 text-left">Who</th>
                    <th className="pr-3 text-left">Change</th>
                    <th className="pr-3 text-left">Before → after</th>
                    <th className="text-left">Outcome</th>
                  </tr>
                </thead>
                <tbody>
                  {[...review.audit].reverse().slice(0, 100).map((entry) => (
                    <tr key={entry.seq} data-testid="role-budget-audit-entry" data-action={entry.action} data-outcome={entry.outcome}>
                      <td className="pr-3">{new Date(entry.at).toLocaleString()}</td>
                      <td className="pr-3">{name(entry.actorId)}</td>
                      <td className="pr-3">
                        {entry.action} <span className="font-mono text-muted-foreground">{entry.target}</span>
                      </td>
                      <td className="pr-3">{entry.before !== undefined ? `${entry.before} → ${entry.after ?? entry.before}` : "—"}</td>
                      <td>{entry.outcome === "allowed" ? "Allowed" : `Denied: ${entry.reason ?? ""}`}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
