/* eslint-disable max-lines -- The Accounts settings section gathers the list, the editor and sign-in in one place. */
import { usePresentationRedactor } from "@/lib/presentationMode.js";
import { useEffect, useState, type ReactNode } from "react";
import {
  ACCOUNT_CONNECTOR_BUILT_KINDS,
  ACCOUNT_CONNECTOR_KIND_LABELS,
  GOOGLE_SCOPES,
  MAIL_SECURITY,
  OAUTH_SCOPE_DESCRIPTIONS,
  type AccountConnectorAccount,
  type AccountConnectorView,
  type AccountSignInPreview,
  type GoogleScope,
} from "@orvlet/shared/account-connectors";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { useAccountConnectors } from "@/hooks/useAccountConnectors.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { CardDavContactsPanel } from "@/settings/CardDavContactsPanel.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { StatusDot } from "@/settings/StatusDot.js";

/**
 * Settings → Connectors → Accounts (specs/account-connectors.md): the user's own mail (IMAP/SMTP),
 * Slack and Google accounts. Saving contacts nothing; Check makes one read; a secret is sent to the
 * Host once and never shown again. Every account is off for every project until turned on.
 */

type BuiltKind = (typeof ACCOUNT_CONNECTOR_BUILT_KINDS)[number];
type MailSecurity = (typeof MAIL_SECURITY)[number];

interface Draft {
  kind: BuiltKind;
  label: string;
  // mail
  address: string;
  username: string;
  imapHost: string;
  imapPort: string;
  imapSecurity: MailSecurity;
  smtpEnabled: boolean;
  smtpHost: string;
  smtpPort: string;
  smtpSecurity: MailSecurity;
  mailboxes: string;
  password: string;
  // slack
  channels: string;
  token: string;
  // google
  clientId: string;
  clientSecret: string;
  scopes: GoogleScope[];
  loginHint: string;
  // carddav
  carddavUrl: string;
  carddavAddressBookUrl: string;
}

const EMPTY_DRAFT: Draft = {
  kind: "mail",
  label: "",
  address: "",
  username: "",
  imapHost: "",
  imapPort: "993",
  imapSecurity: "tls",
  smtpEnabled: true,
  smtpHost: "",
  smtpPort: "465",
  smtpSecurity: "tls",
  mailboxes: "INBOX",
  password: "",
  channels: "",
  token: "",
  clientId: "",
  clientSecret: "",
  scopes: ["openid", "email", "https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/drive.readonly"],
  loginHint: "",
  carddavUrl: "",
  carddavAddressBookUrl: "",
};

const SECURITY_LABELS: Record<MailSecurity, string> = { tls: "TLS (993 / 465)", starttls: "STARTTLS (143 / 587)", none: "None (this Mac or a private network only)" };

const STATUS_TEXT: Record<AccountConnectorView["status"], { text: string; tone: "green" | "amber" | "red" | "muted" }> = {
  ready: { text: "Ready", tone: "green" },
  notChecked: { text: "Not checked", tone: "muted" },
  rejected: { text: "Rejected: update the password or token", tone: "red" },
  signInNeeded: { text: "Sign in again", tone: "amber" },
  error: { text: "Error", tone: "red" },
};

function draftFrom(account: AccountConnectorAccount): Draft {
  const base = { ...EMPTY_DRAFT, kind: account.kind as BuiltKind, label: account.label };
  switch (account.kind) {
    case "mail":
      return {
        ...base,
        address: account.settings.address,
        username: account.settings.username,
        imapHost: account.settings.imap.host,
        imapPort: String(account.settings.imap.port),
        imapSecurity: account.settings.imap.security,
        smtpEnabled: account.settings.smtp !== null,
        smtpHost: account.settings.smtp?.host ?? "",
        smtpPort: String(account.settings.smtp?.port ?? 465),
        smtpSecurity: account.settings.smtp?.security ?? "tls",
        mailboxes: account.settings.mailboxes.join(", "),
      };
    case "slack":
      return { ...base, channels: account.settings.channels.map((channel) => `${channel.id} ${channel.label}`).join("\n") };
    case "google":
      return { ...base, clientId: account.settings.clientId, scopes: [...account.settings.scopes], loginHint: account.settings.loginHint ?? "" };
    case "carddav":
      return { ...base, username: account.settings.username, carddavUrl: account.settings.url, carddavAddressBookUrl: account.settings.addressBookUrl ?? "" };
    default:
      return base;
  }
}

/** The non-secret account draft and the secret fields the user typed (empty fields are not sent). */
function toCommand(draft: Draft): { draft: Record<string, unknown>; secret: Record<string, string> } {
  const label = draft.label.trim();
  const port = (value: string) => Number(value.trim());
  switch (draft.kind) {
    case "mail": {
      const username = draft.username.trim() || draft.address.trim();
      return {
        draft: {
          kind: "mail",
          label,
          settings: {
            address: draft.address.trim(),
            username,
            imap: { host: draft.imapHost.trim(), port: port(draft.imapPort), security: draft.imapSecurity },
            smtp: draft.smtpEnabled ? { host: draft.smtpHost.trim(), port: port(draft.smtpPort), security: draft.smtpSecurity } : null,
            mailboxes: draft.mailboxes.split(/[,\n]/u).map((name) => name.trim()).filter(Boolean),
          },
        },
        secret: draft.password ? { password: draft.password } : {},
      };
    }
    case "slack":
      return {
        draft: {
          kind: "slack",
          label,
          settings: {
            channels: draft.channels
              .split("\n")
              .map((line) => line.trim())
              .filter(Boolean)
              .map((line) => {
                const [id, ...rest] = line.split(/\s+/u);
                return { id: (id ?? "").replace(/^#/u, ""), label: rest.join(" ").replace(/^#/u, "") || (id ?? "") };
              }),
          },
        },
        secret: draft.token ? { token: draft.token } : {},
      };
    case "google":
      return {
        draft: {
          kind: "google",
          label,
          settings: {
            clientId: draft.clientId.trim(),
            scopes: draft.scopes,
            ...(draft.loginHint.trim() ? { loginHint: draft.loginHint.trim() } : {}),
          },
        },
        secret: draft.clientSecret ? { clientSecret: draft.clientSecret } : {},
      };
    case "carddav":
      return {
        draft: {
          kind: "carddav",
          label,
          settings: {
            url: draft.carddavUrl.trim(),
            username: draft.username.trim(),
            ...(draft.carddavAddressBookUrl.trim() ? { addressBookUrl: draft.carddavAddressBookUrl.trim() } : {}),
          },
        },
        secret: draft.password ? { password: draft.password } : {},
      };
  }
}

function Field({ id, label, hint, children }: { id: string; label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id} className="text-ui-sm font-medium text-foreground">
        {label}
      </Label>
      {children}
      {hint ? <p className="text-ui-sm text-foreground-subtle">{hint}</p> : null}
    </div>
  );
}

function TextField({ id, label, value, onChange, type = "text", placeholder, hint, autoComplete }: { id: string; label: string; value: string; onChange: (value: string) => void; type?: string; placeholder?: string; hint?: string; autoComplete?: string }) {
  return (
    <Field id={id} label={label} hint={hint}>
      <Input id={id} type={type} value={value} placeholder={placeholder} autoComplete={autoComplete ?? "off"} data-testid={`account-connector-field-${id}`} onChange={(event) => onChange(event.target.value)} />
    </Field>
  );
}

function SecuritySelect({ id, value, onChange }: { id: string; value: MailSecurity; onChange: (value: MailSecurity) => void }) {
  return (
    <Field id={id} label={id.startsWith("imap") ? "Incoming security" : "Outgoing security"}>
      <Select value={value} onValueChange={(next) => onChange(next as MailSecurity)}>
        <SelectTrigger id={id} data-testid={`account-connector-field-${id}`}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {MAIL_SECURITY.map((option) => (
            <SelectItem key={option} value={option}>
              {SECURITY_LABELS[option]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
}

function AccountForm({ initial, editing, busy, onCancel, onSave }: { initial: Draft; editing: boolean; busy: boolean; onCancel: () => void; onSave: (draft: Draft) => Promise<void> }) {
  const [draft, setDraft] = useState<Draft>(initial);
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((current) => ({ ...current, [key]: value }));
  return (
    <form
      className="space-y-4 border-t border-border px-4 py-4"
      data-testid="account-connector-form"
      onSubmit={(event) => {
        event.preventDefault();
        void onSave(draft);
      }}
    >
      {editing ? null : (
        <Field id="kind" label="Kind">
          <Select value={draft.kind} onValueChange={(next) => set("kind", next as BuiltKind)}>
            <SelectTrigger id="kind" data-testid="account-connector-field-kind">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ACCOUNT_CONNECTOR_BUILT_KINDS.map((kind) => (
                <SelectItem key={kind} value={kind}>
                  {ACCOUNT_CONNECTOR_KIND_LABELS[kind]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      )}
      <TextField id="label" label="Name" value={draft.label} onChange={(value) => set("label", value)} placeholder="Work mail" hint="Shown in approvals and to the model." />
      {draft.kind === "mail" ? (
        <>
          <TextField id="address" label="Email address" value={draft.address} onChange={(value) => set("address", value)} placeholder="you@example.com" hint="Mail is sent only from this address." />
          <TextField id="username" label="User name" value={draft.username} onChange={(value) => set("username", value)} placeholder="Defaults to the address" />
          <div className="grid gap-4 sm:grid-cols-3">
            <TextField id="imapHost" label="Incoming (IMAP) server" value={draft.imapHost} onChange={(value) => set("imapHost", value)} placeholder="imap.gmail.com" />
            <TextField id="imapPort" label="IMAP port" value={draft.imapPort} onChange={(value) => set("imapPort", value)} />
            <SecuritySelect id="imapSecurity" value={draft.imapSecurity} onChange={(value) => set("imapSecurity", value)} />
          </div>
          <label className="flex items-center gap-2 text-ui-base text-foreground">
            <Checkbox checked={draft.smtpEnabled} data-testid="account-connector-field-smtpEnabled" onCheckedChange={(checked) => set("smtpEnabled", checked === true)} />
            This account can send mail (SMTP)
          </label>
          {draft.smtpEnabled ? (
            <div className="grid gap-4 sm:grid-cols-3">
              <TextField id="smtpHost" label="Outgoing (SMTP) server" value={draft.smtpHost} onChange={(value) => set("smtpHost", value)} placeholder="smtp.gmail.com" />
              <TextField id="smtpPort" label="SMTP port" value={draft.smtpPort} onChange={(value) => set("smtpPort", value)} />
              <SecuritySelect id="smtpSecurity" value={draft.smtpSecurity} onChange={(value) => set("smtpSecurity", value)} />
            </div>
          ) : null}
          <TextField id="mailboxes" label="Readable mailboxes" value={draft.mailboxes} onChange={(value) => set("mailboxes", value)} placeholder="INBOX, Receipts" hint="Comma-separated; the agent can read only these (1–20)." />
          <TextField id="password" label={editing ? "Password (leave empty to keep the saved one)" : "Password or app password"} type="password" value={draft.password} onChange={(value) => set("password", value)} autoComplete="new-password" hint="Gmail and Google Workspace need an app password. Stored in this Mac's OS-protected credential file; never shown again." />
        </>
      ) : null}
      {draft.kind === "slack" ? (
        <>
          <Field id="channels" label="Channels" hint="One per line: the channel ID (C…) and a name, for example C0123456789 general. The agent can read and post only in these.">
            <Textarea id="channels" value={draft.channels} rows={3} data-testid="account-connector-field-channels" onChange={(event) => set("channels", event.target.value)} />
          </Field>
          <TextField id="token" label={editing ? "Token (leave empty to keep the saved one)" : "Slack token"} type="password" value={draft.token} onChange={(value) => set("token", value)} autoComplete="new-password" hint="A bot (xoxb-) or user (xoxp-) token of your own Slack app with the channels:history, channels:read and chat:write scopes." />
        </>
      ) : null}
      {draft.kind === "google" ? (
        <>
          <TextField id="clientId" label="OAuth client ID" value={draft.clientId} onChange={(value) => set("clientId", value)} placeholder="….apps.googleusercontent.com" hint="Your own Google Cloud OAuth client of type Desktop app. Orvlet registers nothing with Google." />
          <TextField id="clientSecret" label={editing ? "Client secret (leave empty to keep the saved one)" : "Client secret"} type="password" value={draft.clientSecret} onChange={(value) => set("clientSecret", value)} autoComplete="new-password" />
          <TextField id="loginHint" label="Account hint (optional)" value={draft.loginHint} onChange={(value) => set("loginHint", value)} placeholder="you@gmail.com" />
          <div className="space-y-2">
            <span className="text-ui-sm font-medium text-foreground">Scopes</span>
            {GOOGLE_SCOPES.map((scope) => (
              <label key={scope} className="flex items-start gap-2 text-ui-base text-foreground">
                <Checkbox
                  checked={draft.scopes.includes(scope)}
                  data-testid={`account-connector-scope-${scope.split("/").pop()}`}
                  onCheckedChange={(checked) => set("scopes", checked === true ? [...new Set([...draft.scopes, scope])] : draft.scopes.filter((candidate) => candidate !== scope))}
                />
                <span>
                  {OAUTH_SCOPE_DESCRIPTIONS[scope]} <span className="font-mono text-ui-sm text-foreground-subtle">{scope}</span>
                </span>
              </label>
            ))}
          </div>
        </>
      ) : null}
      {draft.kind === "carddav" ? (
        <>
          <TextField id="carddavUrl" label="CardDAV server or address book address" value={draft.carddavUrl} onChange={(value) => set("carddavUrl", value)} placeholder="https://cloud.example.test/remote.php/dav/" hint="https, or http only on this Mac or a private network. Leave the address book field empty to use the one address book the server advertises." />
          <TextField id="carddavAddressBookUrl" label="Address book address (optional)" value={draft.carddavAddressBookUrl} onChange={(value) => set("carddavAddressBookUrl", value)} placeholder="https://cloud.example.test/remote.php/dav/addressbooks/user/contacts/" hint="Use this when the account has several address books. It must be on the same server." />
          <TextField id="carddavUsername" label="User name" value={draft.username} onChange={(value) => set("username", value)} placeholder="you@example.com" autoComplete="username" />
          <TextField id="carddavPassword" label={editing ? "Password (leave empty to keep the saved one)" : "Password or app password"} type="password" value={draft.password} onChange={(value) => set("password", value)} autoComplete="new-password" hint="Stored in this Mac's OS-protected credential file; never shown again. Contacts are a separate account kind from mail and never use a mail account's address book." />
          <p className="text-ui-sm text-foreground-subtle">Import and export appear here after the account is saved. Nothing is read or written until you press Check, ask the agent, or choose a file.</p>
        </>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" size="lg" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
        <Button type="submit" size="lg" disabled={busy} data-testid="account-connector-save">
          {editing ? "Save changes" : "Add account"}
        </Button>
      </div>
    </form>
  );
}

function SignInPanel({ preview, busy, onContinue, onCancel }: { preview: AccountSignInPreview; busy: boolean; onContinue: () => Promise<void>; onCancel: () => void }) {
  return (
    <div className="space-y-3 border-t border-border px-4 py-4 text-ui-base" data-testid="account-connector-signin-preview">
      <p className="font-medium text-foreground">Nothing has been contacted yet. Continue in browser opens Google's consent page with:</p>
      <dl className="grid gap-1 text-ui-sm">
        <div><dt className="inline text-foreground-subtle">Client ID: </dt><dd className="inline font-mono break-all">{preview.clientId}</dd></div>
        <div><dt className="inline text-foreground-subtle">Source: </dt><dd className="inline font-mono break-all">{preview.authorizationEndpoint}</dd></div>
        <div><dt className="inline text-foreground-subtle">Tokens from: </dt><dd className="inline font-mono break-all">{preview.tokenEndpoint}</dd></div>
        {preview.loginHint ? <div><dt className="inline text-foreground-subtle">Account hint: </dt><dd className="inline">{preview.loginHint}</dd></div> : null}
        <div><dt className="inline text-foreground-subtle">Answer returns to: </dt><dd className="inline font-mono break-all">{preview.redirectUri}</dd></div>
      </dl>
      <ul className="list-disc space-y-1 pl-5 text-ui-sm">
        {preview.scopes.map((scope) => (
          <li key={scope.scope}>
            {scope.description} <span className="font-mono text-foreground-subtle">{scope.scope}</span>
          </li>
        ))}
      </ul>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" size="lg" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
        <Button type="button" size="lg" disabled={busy} data-testid="account-connector-signin-continue" onClick={() => void onContinue()}>
          Continue in browser
        </Button>
      </div>
    </div>
  );
}

export function AccountConnectorsSection({ project, isRemoteWorkspace }: { project: string | null; isRemoteWorkspace: boolean }) {
  const redact = usePresentationRedactor();
  const platform = useOptionalPlatform();
  const { available, state, run: runCommand, previewSignIn, startSignIn: startHostSignIn, cancelSignIn, refresh } = useAccountConnectors();
  const [busy, setBusy] = useState(false);
  const run = async (command: Parameters<typeof runCommand>[0]) => {
    setBusy(true);
    try {
      return await runCommand(command);
    } catch {
      return null;
    } finally {
      setBusy(false);
    }
  };
  const signInPreview = async (accountId: string) => {
    setBusy(true);
    try {
      return await previewSignIn(accountId);
    } catch {
      return null;
    } finally {
      setBusy(false);
    }
  };
  const [form, setForm] = useState<{ editing?: AccountConnectorAccount; draft: Draft } | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [signIn, setSignIn] = useState<{ accountId: string; preview: AccountSignInPreview } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setRemoving(null);
  }, [state?.accounts.length]);

  if (!available) return null;

  const report = (message: string | undefined, ok: boolean) => {
    if (!message) return;
    setNotice(message);
    toast(message, ok ? {} : { variant: "warning" });
  };

  const save = async (draft: Draft) => {
    const command = toCommand(draft);
    const result = await run({
      type: "save",
      ...(form?.editing ? { accountId: form.editing.id } : {}),
      draft: command.draft,
      ...(Object.keys(command.secret).length > 0 ? { secret: command.secret } : {}),
    });
    if (!result) return;
    report(result.message, result.ok);
    if (result.ok) setForm(null);
  };

  const startSignIn = async (accountId: string) => {
    const preview = await signInPreview(accountId);
    if (!preview) {
      report("The sign-in could not be prepared.", false);
      return;
    }
    setSignIn({ accountId, preview });
  };

  const continueSignIn = async () => {
    if (!signIn) return;
    setBusy(true);
    let status;
    try {
      status = await startHostSignIn(signIn.accountId);
    } catch {
      report("The sign-in could not be started.", false);
      return;
    } finally {
      setBusy(false);
    }
    if (status.state !== "pending") {
      report(status.state === "failed" ? status.message : "The sign-in could not be started.", false);
      return;
    }
    setSignIn(null);
    const opened = await platform?.openExternal(status.authorizeUrl).catch(() => ({ opened: false }));
    if (!opened?.opened) {
      await cancelSignIn(signIn.accountId).catch(() => undefined);
      report("The browser could not be opened; the sign-in was cancelled.", false);
      return;
    }
    report("Continue in the browser; Orvlet waits up to 10 minutes for the answer.", true);
  };

  return (
    <SettingsSubsection
      title="Accounts"
      description="Your own mail (IMAP and SMTP), Slack, Google and CardDAV contact accounts, with your own credentials or your own OAuth client; no Orvlet account, no vendor catalog, no relay. Each account is off for every project until you turn it on. The agent asks before reading an account's resource unless you allowed it for the project, and asks every time before sending, posting, writing or changing a contact. Nothing is contacted when you save; Check makes one read. Contact import/export is previewed before any remote write."
    >
      <div data-testid="settings-account-connectors">
        {state?.problem ? <p className="px-4 py-3 text-ui-sm text-destructive">{state.problem}</p> : null}
        {isRemoteWorkspace ? (
          <p className="px-4 py-3 text-ui-base text-foreground-subtle">Accounts work with local workspaces only; the current workspace is remote.</p>
        ) : null}
        {state && state.accounts.length === 0 && !form ? (
          <p className="px-4 py-3 text-ui-base text-foreground-subtle" data-testid="settings-account-connectors-empty">
            No accounts yet.
          </p>
        ) : null}
        {state?.accounts.map((view) => {
          const { account } = view;
          const status = STATUS_TEXT[view.status];
          const used = project !== null && account.projects.includes(project);
          const summary =
            account.kind === "mail"
              ? `${redact(account.settings.address)} · IMAP ${account.settings.imap.host} · mailboxes ${account.settings.mailboxes.join(", ")}${account.settings.smtp ? ` · SMTP ${account.settings.smtp.host}` : " · cannot send"}`
              : account.kind === "slack"
                ? `channels ${account.settings.channels.map((channel) => `#${channel.label}`).join(", ")}`
                : account.kind === "google"
                  ? `client ${account.settings.clientId} · ${account.settings.scopes.length} scope(s)`
                  : account.kind === "carddav"
                    ? `contacts at ${account.settings.url}${account.settings.addressBookUrl ? ` · address book ${account.settings.addressBookUrl}` : ""}`
                    : "not available in this version";
          return (
            <div key={account.id} data-testid={`account-connector-row-${account.id}`} data-account-kind={account.kind}>
              <SettingsRow
                label={
                  <span className="flex flex-wrap items-center gap-2">
                    <StatusDot tone={status.tone} />
                    <span data-testid={`account-connector-label-${account.id}`}>{account.label}</span>
                    <span className="text-ui-sm font-normal text-foreground-subtle">{ACCOUNT_CONNECTOR_KIND_LABELS[account.kind]}</span>
                    <span className="text-ui-sm font-normal text-foreground-subtle" data-testid={`account-connector-status-${account.id}`}>
                      {view.signIn?.state === "pending" ? "Waiting for the browser…" : status.text}
                    </span>
                  </span>
                }
                description={
                  <span className="block space-y-1">
                    <span className="block" data-testid={`account-connector-identity-${account.id}`}>
                      {account.kind === "carddav"
                        ? account.identity
                          ? `Connected to ${account.identity}`
                          : "Address book not checked yet"
                        : account.identity
                          ? `Signed in as ${account.identity}`
                          : "Identity not checked yet"}
                    </span>
                    <span className="block break-all">{summary}</span>
                    {view.lastError ? (
                      <span className="block text-destructive" data-testid={`account-connector-error-${account.id}`}>
                        {view.lastError}
                      </span>
                    ) : null}
                    <span className="block" data-testid={`account-connector-used-${account.id}`}>
                      {project === null ? "Open a project to use this account in it." : used ? "Used in this project." : "Not used in this project."}
                    </span>
                  </span>
                }
                controlLayout="stacked"
                control={
                  <div className="flex flex-wrap gap-2">
                    {project !== null ? (
                      <Button type="button" size="lg" variant={used ? "outline" : "default"} disabled={busy || isRemoteWorkspace} data-testid={`account-connector-use-${account.id}`} onClick={() => void run({ type: "setProject", accountId: account.id, project, enabled: !used }).then((result) => report(result?.ok ? (used ? "The account is no longer used in this project." : "The account is now used in this project.") : result?.message, Boolean(result?.ok)))}>
                        {used ? "Stop using in this project" : "Use in this project"}
                      </Button>
                    ) : null}
                    {account.kind === "google" ? (
                      <Button type="button" size="lg" variant="outline" disabled={busy || view.signIn?.state === "pending"} data-testid={`account-connector-signin-${account.id}`} onClick={() => void startSignIn(account.id)}>
                        Sign in…
                      </Button>
                    ) : null}
                    <Button type="button" size="lg" variant="outline" disabled={busy} data-testid={`account-connector-check-${account.id}`} onClick={() => void run({ type: "check", accountId: account.id }).then((result) => report(result?.message, Boolean(result?.ok)))}>
                      Check
                    </Button>
                    <Button type="button" size="lg" variant="outline" disabled={busy} data-testid={`account-connector-edit-${account.id}`} onClick={() => setForm({ editing: account, draft: draftFrom(account) })}>
                      Edit
                    </Button>
                    {removing === account.id ? (
                      <>
                        <Button type="button" size="lg" variant="destructive" disabled={busy} data-testid={`account-connector-remove-confirm-${account.id}`} onClick={() => void run({ type: "remove", accountId: account.id }).then((result) => report(result?.message, Boolean(result?.ok)))}>
                          Remove account and its secret
                        </Button>
                        <Button type="button" size="lg" variant="outline" onClick={() => setRemoving(null)}>
                          Keep
                        </Button>
                      </>
                    ) : (
                      <Button type="button" size="lg" variant="outline" disabled={busy} data-testid={`account-connector-remove-${account.id}`} onClick={() => setRemoving(account.id)}>
                        Remove
                      </Button>
                    )}
                  </div>
                }
              />
              {signIn?.accountId === account.id ? (
                <SignInPanel preview={signIn.preview} busy={busy} onContinue={continueSignIn} onCancel={() => setSignIn(null)} />
              ) : null}
              {account.kind === "carddav" ? <CardDavContactsPanel accountId={account.id} busy={busy} run={run} report={report} /> : null}
              {form?.editing?.id === account.id ? (
                <AccountForm key={`edit-${account.id}`} initial={form.draft} editing busy={busy} onCancel={() => setForm(null)} onSave={save} />
              ) : null}
            </div>
          );
        })}
        {form && !form.editing ? (
          <AccountForm key="new" initial={form.draft} editing={false} busy={busy} onCancel={() => setForm(null)} onSave={save} />
        ) : (
          <div className="flex flex-wrap items-center gap-3 border-t border-border px-4 py-3 first:border-t-0">
            <Button type="button" size="lg" disabled={busy || Boolean(form)} data-testid="settings-account-connectors-add" onClick={() => setForm({ draft: { ...EMPTY_DRAFT } })}>
              Add account
            </Button>
            <Button type="button" size="lg" variant="outline" disabled={busy} onClick={() => void refresh()}>
              Refresh
            </Button>
            {notice ? (
              <span className="text-ui-sm text-foreground-subtle" role="status" data-testid="settings-account-connectors-notice">
                {notice}
              </span>
            ) : null}
          </div>
        )}
      </div>
    </SettingsSubsection>
  );
}
