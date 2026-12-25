/** Device hosts over SSH (row 3165, specs/device-ssh-hosts.md): the contract between Settings → Devices and Main. */
export interface DeviceHostView {
  id: string;
  alias: string;
  user?: string;
  port: number;
  identityFile?: string;
}

export type DeviceHostsCommand =
  | { kind: "list" }
  | { kind: "add"; alias: string; user?: string; port?: number | string; identityFile?: string }
  | { kind: "remove"; hostId: string }
  | { kind: "test"; hostId: string }
  | { kind: "trust"; hostId: string; keyType: string; keyBase64: string };

export interface DeviceHostTestLine {
  name: string;
  ok: boolean;
  detail: string;
}

export type DeviceHostsResult =
  | { ok: true; hosts: DeviceHostView[]; lines?: DeviceHostTestLine[] }
  | { ok: false; code: string; message: string; hosts?: DeviceHostView[]; unknownKey?: { keyType: string; keyBase64: string; fingerprint: string } };
