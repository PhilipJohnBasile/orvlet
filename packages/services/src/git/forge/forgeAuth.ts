import { FORGE_ENV_VARS, withoutForgeCredentialOverrides } from "./forgeCredentialEnvironment.js";
export { FORGE_ENV_VARS } from "./forgeCredentialEnvironment.js";
// Per-host source-control auth resolution (specs/source-control-forges.md, row 3036).
// Order: off -> saved token -> enabled environment token -> the host's CLI -> none.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import type { ForgeAuthMethod, ForgeHostSettingsPatch, ForgeHostStatus, ForgeKind } from "@orvlet/shared";
import { redactGitHubSecrets, runProcess, type ProcessResult } from "../githubService.js";

export interface ForgeCredentialStore {
  load(key: string): Promise<string | null>;
  save(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface ForgeHostSetting {
  enabled?: boolean;
  allowEnvToken?: boolean;
  account?: string;
  /** Set by the user for a host whose kind cannot be detected. */
  kind?: ForgeKind;
  /** `http` for a self-hosted server the user typed with http://; https otherwise. */
  scheme?: "http" | "https";
}
export interface ForgeSettingsFile { hosts: Record<string, ForgeHostSetting> }

export interface ForgeSettingsStore {
  load(): Promise<ForgeSettingsFile>;
  save(settings: ForgeSettingsFile): Promise<void>;
}

export function createMemoryForgeSettingsStore(initial: ForgeSettingsFile = { hosts: {} }): ForgeSettingsStore {
  let current = structuredClone(initial);
  return { load: async () => structuredClone(current), save: async (next) => { current = structuredClone(next); } };
}

export function createFileForgeSettingsStore(path: string): ForgeSettingsStore {
  return {
    async load() {
      try {
        const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<ForgeSettingsFile>;
        if (!parsed || !parsed.hosts || typeof parsed.hosts !== "object" || Array.isArray(parsed.hosts)) throw new Error("Invalid policy");
        for (const entry of Object.values(parsed.hosts)) {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)
            || (entry.enabled !== undefined && typeof entry.enabled !== "boolean")
            || (entry.allowEnvToken !== undefined && typeof entry.allowEnvToken !== "boolean")
            || (entry.account !== undefined && typeof entry.account !== "string")
            || (entry.scheme !== undefined && entry.scheme !== "http" && entry.scheme !== "https")
            || (entry.kind !== undefined && !Object.hasOwn(FORGE_CLI, entry.kind))) throw new Error("Invalid policy");
        }
        return { hosts: parsed.hosts };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { hosts: {} };
        throw new Error("The saved source-control host policy could not be read. Restore access or repair the policy and try again.");
      }
    },
    async save(settings) {
      await mkdir(dirname(path), { recursive: true });
      const temp = `${path}.${process.pid}.tmp`;
      await writeFile(temp, JSON.stringify(settings, null, 2), { mode: 0o600 });
      await rename(temp, path);
    },
  };
}

export function hostKey(kind: ForgeKind, host: string): string { return `${kind}:${host.toLowerCase()}`; }
export function forgeTokenKey(kind: ForgeKind, host: string): string { return `forge:${kind}:token:${host.toLowerCase()}`; }
export function forgeEmailKey(kind: ForgeKind, host: string): string { return `forge:${kind}:email:${host.toLowerCase()}`; }


export const FORGE_CLI: Record<ForgeKind, string | null> = {
  github: "gh",
  gitlab: "glab",
  forgejo: "fj",
  gitea: "tea",
  bitbucket: null,
  "azure-devops": "az",
  gitcafe: "cafe",
  "tanstack-source": "src",
  "cursor-origin": "origin",
};

export type CliName = "gh" | "glab" | "fj" | "tea" | "az" | "cafe" | "src" | "origin";

export interface CliAccounts { installed: boolean; accounts: string[]; detail?: string }

export interface ForgeAuthResolution {
  status: ForgeHostStatus;
  /** Present for saved-token and env-token only; never leaves the Host. */
  token: string | null;
  email: string | null;
  cli: string | null;
  /** Explicit account selection survives an unavailable CLI result; never authorizes anonymous fallback. */
  selectedAccount?: string;
}

export interface ForgeAuthOptions {
  credentialStore?: ForgeCredentialStore;
  /** Canonical GitHub owner; legacy generic GitHub records are never selected. */
  githubCredentials?: { load(host: string): Promise<string | null>; save(host: string, token: string): Promise<void>; clear(host: string): Promise<void> };
  settings?: ForgeSettingsStore;
  env?: () => NodeJS.ProcessEnv;
  /** Test seam: command names or absolute paths per CLI. */
  commands?: Partial<Record<CliName, string>>;
  run?: (command: string, args: string[], env: NodeJS.ProcessEnv) => Promise<ProcessResult>;
  /** Resolves the login a token belongs to; failures return null. */
  identifyToken?: (kind: ForgeKind, host: string, origin: string, token: string, email: string | null) => Promise<string | null>;
}

export interface ForgeServerLocation { authority: string; scheme: "http" | "https"; subPath: string }

export interface ForgeAuth {
  resolve(kind: ForgeKind, host: string, where?: ForgeServerLocation, identifyAccount?: boolean): Promise<ForgeAuthResolution>;
  saveToken(kind: ForgeKind, host: string, token: string, email?: string): Promise<void>;
  clearToken(kind: ForgeKind, host: string): Promise<void>;
  patch(patch: ForgeHostSettingsPatch): Promise<void>;
  setKind(host: string, kind: ForgeKind | null, scheme?: "http" | "https"): Promise<void>;
  kindFor(host: string): Promise<ForgeKind | null>;
  /** Hosts the user added by choosing a kind for them. */
  customHosts(): Promise<Array<{ kind: ForgeKind; host: string; scheme: "http" | "https" }>>;
  /** The CLI binary Orvlet runs for a CLI name. */
  command(name: CliName): string;
  cliEnv(): NodeJS.ProcessEnv;
}

function cleanEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...base, NO_COLOR: "1", CLICOLOR: "0", DO_NOT_TRACK: "1", GH_PROMPT_DISABLED: "1", GLAB_NO_PROMPT: "1", PAGER: "cat", GIT_TERMINAL_PROMPT: "0" };
}


function lines(text: string): string[] { return text.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean); }

export function createForgeAuth(options: ForgeAuthOptions = {}): ForgeAuth {
  const settings = options.settings ?? createMemoryForgeSettingsStore();
  const readEnv = options.env ?? (() => process.env);
  // ORVLET_GH_BINARY (an absolute path) names the GitHub CLI for every GitHub call, account probes included
  // (specs/github.md, "Authentication"); a relative or empty value is ignored.
  const command = (name: CliName) => {
    if (options.commands?.[name]) return options.commands[name]!;
    if (name === "gh") {
      const fromEnv = readEnv()["ORVLET_GH_BINARY"]?.trim();
      if (fromEnv && isAbsolute(fromEnv)) return fromEnv;
    }
    return name;
  };
  const run = options.run ?? ((cmd: string, args: string[], env: NodeJS.ProcessEnv) =>
    runProcess(cmd, args, { cwd: process.cwd(), env, timeoutMs: 8_000 }));

  async function cliAccounts(kind: ForgeKind, host: string, where: ForgeServerLocation): Promise<CliAccounts> {
    const authority = where.authority;
    const env = withoutForgeCredentialOverrides(cleanEnv(readEnv()));
    const exec = (name: CliName, args: string[]) => run(command(name), args, env);
    if (kind === "github") {
      const r = await exec("gh", ["auth", "status", "--hostname", host]);
      if (r.notFound) return { installed: false, accounts: [] };
      const accounts = [...new Set(lines(`${r.stdout}\n${r.stderr}`).flatMap((line) => {
        const m = /Logged in to \S+ (?:account|as) (\S+)/u.exec(line);
        return m ? [m[1]!] : [];
      }))];
      return { installed: true, accounts };
    }
    if (kind === "gitlab") {
      const r = await exec("glab", ["auth", "status", "--hostname", host]);
      if (r.notFound) return { installed: false, accounts: [] };
      const accounts = [...new Set(lines(`${r.stdout}\n${r.stderr}`).flatMap((line) => {
        const m = /Logged in to \S+ (?:as|account) (\S+)/u.exec(line);
        return m ? [m[1]!.replace(/[()]/gu, "")] : [];
      }))];
      return { installed: true, accounts };
    }
    if (kind === "forgejo" || kind === "gitea") {
      const teaLogins = async (): Promise<CliAccounts> => {
        const r = await exec("tea", ["login", "list", "-o", "json"]);
        if (r.notFound) return { installed: false, accounts: [] };
        try {
          const rows = JSON.parse(r.stdout) as Array<{ name?: string; url?: string; user?: string }>;
          const accounts = rows.filter((row) => {
            try {
              const url = new URL(row.url ?? "");
              return url.host.toLowerCase() === authority.toLowerCase() && url.pathname.replace(/\/+$/u, "") === where.subPath;
            } catch { return false; }
          }).map((row) => `${row.user ?? row.name ?? ""}`).filter(Boolean);
          return { installed: true, accounts: [...new Set(accounts)] };
        } catch { return { installed: true, accounts: [] }; }
      };
      if (kind === "forgejo") {
        const r = await exec("fj", ["-H", where.scheme === "http" ? `http://${authority}` : authority, "whoami"]);
        // fj 0.6 does not keep a URL sub-path when checking its account, so sub-path servers use tea.
        if (!r.notFound && where.subPath) return teaLogins();
        if (!r.notFound) {
          const m = /signed into (\S+?)@/u.exec(`${r.stdout}\n${r.stderr}`);
          if (m) return { installed: true, accounts: [m[1]!] };
          const fallback = await teaLogins();
          return fallback.accounts.length ? fallback : { installed: true, accounts: [] };
        }
      }
      return teaLogins();
    }
    if (kind === "azure-devops") {
      const r = await exec("az", ["account", "show", "--query", "user.name", "-o", "tsv"]);
      if (r.notFound) return { installed: false, accounts: [] };
      const name = lines(r.stdout)[0];
      if (!name || r.exitCode !== 0) return { installed: true, accounts: [] };
      const ext = await exec("az", ["extension", "show", "--name", "azure-devops", "--query", "version", "-o", "tsv"]);
      return ext.exitCode === 0
        ? { installed: true, accounts: [name] }
        : { installed: true, accounts: [], detail: "Install the Azure DevOps extension: az extension add --name azure-devops" };
    }
    if (kind === "gitcafe") {
      const r = await exec("cafe", ["auth", "status", "--host", host]);
      if (r.notFound) return { installed: false, accounts: [] };
      const accounts = lines(`${r.stdout}\n${r.stderr}`).flatMap((line) => {
        const m = /Logged in (?:to \S+ )?as (\S+)/u.exec(line);
        return m ? [m[1]!] : [];
      });
      return { installed: true, accounts };
    }
    if (kind === "tanstack-source") {
      const r = await exec("src", ["auth", "status", "--host", host]);
      if (r.notFound) return { installed: false, accounts: [] };
      const accounts = lines(`${r.stdout}\n${r.stderr}`).flatMap((line) => {
        const m = /(?:Logged|Signed) in (?:to \S+ )?as @?(\S+)/iu.exec(line);
        return m ? [m[1]!] : [];
      });
      return { installed: true, accounts: [...new Set(accounts)] };
    }
    if (kind === "cursor-origin") {
      const r = await exec("origin", ["auth", "status", "--json"]);
      if (r.notFound) return { installed: false, accounts: [] };
      try {
        const parsed = JSON.parse(r.stdout) as {
          authenticated?: boolean;
          tokenValid?: boolean;
          account?: { email?: string | null } | null;
        };
        const email = parsed.authenticated && parsed.tokenValid !== false ? parsed.account?.email?.trim() : "";
        return { installed: true, accounts: email ? [email] : [] };
      } catch {
        return { installed: true, accounts: [] };
      }
    }
    return { installed: false, accounts: [] };
  }

  async function resolve(kind: ForgeKind, host: string, whereIn?: ForgeServerLocation, identifyAccount = true): Promise<ForgeAuthResolution> {
    const where: ForgeServerLocation = whereIn ?? { authority: host, scheme: "https", subPath: "" };
    const origin = `${where.scheme}://${where.authority}${where.subPath}`;
    const file = await settings.load();
    const setting = file.hosts[hostKey(kind, host)] ?? {};
    const enabled = setting.enabled !== false;
    const envNames = FORGE_ENV_VARS[kind];
    const env = readEnv();
    const envName = envNames.find((name) => (env[name] ?? "").trim().length > 0) ?? envNames[0] ?? null;
    const readCredential = async (key: string): Promise<string | null> => {
      try {
        return await options.credentialStore!.load(key);
      } catch {
        throw new Error("The saved source-control credential could not be read. Unlock secure storage and try again.");
      }
    };
    const saved = !enabled ? null : kind === "github" && options.githubCredentials
      ? await options.githubCredentials.load(host)
      : kind !== "github" && options.credentialStore ? await readCredential(forgeTokenKey(kind, host)) : null;
    let email = enabled && options.credentialStore && kind === "bitbucket"
      ? await readCredential(forgeEmailKey(kind, host))
      : null;
    // GitCafe documents "saved token, CAFE_TOKEN, cafe login": its environment token needs no opt-in.
    const envTokenAllowed = kind === "gitcafe" ? true : setting.allowEnvToken === true;
    const cliName = FORGE_CLI[kind];
    const cli = enabled && !saved && !(envTokenAllowed && (env[envName ?? ""] ?? "").trim()) ? await cliAccounts(kind, host, where) : { installed: false, accounts: [] as string[] };
    const envValue = (env[envName ?? ""] ?? "").trim();

    let method: ForgeAuthMethod = "none";
    let account: string | null = null;
    let token: string | null = null;
    let detail = "";
    const identify = async (value: string): Promise<string | null> =>
      identifyAccount && options.identifyToken ? options.identifyToken(kind, host, origin, value, email).catch(() => null) : null;
    if (!enabled) {
      method = "off";
      detail = "Turned off for this host. Nothing is called.";
    } else if (saved) {
      method = "saved-token";
      token = saved;
      account = await identify(saved);
      detail = "Using the token you saved in Orvlet.";
    } else if (envTokenAllowed && envValue) {
      method = "env-token";
      token = envValue;
      // An Atlassian API token pairs with BITBUCKET_EMAIL; an access token stands alone.
      email = kind === "bitbucket" && envName === "BITBUCKET_API_TOKEN" ? (env.BITBUCKET_EMAIL ?? "").trim() || null : null;
      account = await identify(envValue);
      detail = `Using ${envName} from the environment.`;
    } else if (cli.accounts.length > 0) {
      method = "cli";
      const picked = setting.account && cli.accounts.includes(setting.account) ? setting.account : null;
      if (setting.account && !picked) {
        method = "none";
        detail = "The selected CLI account is unavailable. Sign in to that account or explicitly choose another account.";
      } else {
        account = picked ?? cli.accounts[0] ?? null;
        detail = `Using the ${cliName} login${cli.accounts.length > 1 ? " (several accounts: pick one)" : ""}.`;
      }
    } else {
      detail = cli.detail
        ?? (cliName && !cli.installed ? `Install ${cliName} and sign in, or paste a token.` : cliName ? `Sign in with ${cliName}, or paste a token.` : "Paste a token.");
    }
    if (enabled && method === "cli" && !envTokenAllowed && envValue) {
      detail += ` ${envName} is set but not used: turn on "Use ${envName} from the environment" for this host to allow it.`;
    }
    return {
      status: {
        kind, host, enabled, method, account, accounts: cli.accounts, tokenSaved: Boolean(saved), envVar: envName,
        envTokenAllowed, cli: cliName, cliInstalled: cli.installed, detail: redactGitHubSecrets(detail),
      },
      token, email, cli: cliName, ...(setting.account ? { selectedAccount: setting.account } : {}),
    };
  }

  async function mutate(kind: ForgeKind, host: string, change: (entry: ForgeHostSetting) => ForgeHostSetting): Promise<void> {
    const file = await settings.load();
    const key = hostKey(kind, host);
    file.hosts[key] = change(file.hosts[key] ?? {});
    await settings.save(file);
  }

  return {
    resolve,
    async saveToken(kind, host, token, email) {
      if (kind === "github") {
        if (!options.githubCredentials) throw new Error("The canonical GitHub credential owner is unavailable.");
        return options.githubCredentials.save(host, token);
      }
      if (!options.credentialStore) throw new Error("Secure credential storage is not available on this host.");
      const trimmed = token.trim();
      if (!trimmed) throw new Error("Paste a token to save.");
      // Only this host's keys are written: other hosts' tokens are never read, rewritten or deleted.
      await options.credentialStore.save(forgeTokenKey(kind, host), trimmed);
      if (kind === "bitbucket") {
        if (email?.trim()) await options.credentialStore.save(forgeEmailKey(kind, host), email.trim());
        else await options.credentialStore.delete(forgeEmailKey(kind, host));
      }
    },
    async clearToken(kind, host) {
      if (kind === "github") {
        if (!options.githubCredentials) throw new Error("The canonical GitHub credential owner is unavailable.");
        return options.githubCredentials.clear(host);
      }
      if (!options.credentialStore) throw new Error("Secure credential storage is not available on this host.");
      await options.credentialStore.delete(forgeTokenKey(kind, host));
      if (kind === "bitbucket") await options.credentialStore.delete(forgeEmailKey(kind, host));
    },
    async patch(patch) {
      await mutate(patch.kind, patch.host, (entry) => {
        const next = { ...entry };
        if (patch.enabled !== undefined) next.enabled = patch.enabled;
        if (patch.allowEnvToken !== undefined) next.allowEnvToken = patch.allowEnvToken;
        if (patch.account !== undefined) { if (patch.account === null) delete next.account; else next.account = patch.account; }
        return next;
      });
    },
    async setKind(host, kind, scheme) {
      const file = await settings.load();
      const key = `kind:${host.toLowerCase()}`;
      if (kind) file.hosts[key] = { kind, ...(scheme === "http" ? { scheme } : {}) }; else delete file.hosts[key];
      await settings.save(file);
    },
    async kindFor(host) {
      const file = await settings.load();
      return file.hosts[`kind:${host.toLowerCase()}`]?.kind ?? null;
    },
    async customHosts() {
      const file = await settings.load();
      return Object.entries(file.hosts).flatMap(([key, value]) => (key.startsWith("kind:") && value.kind ? [{ kind: value.kind, host: key.slice(5), scheme: value.scheme ?? "https" as const }] : []));
    },
    command,
    cliEnv: () => cleanEnv(readEnv()),
  };
}
