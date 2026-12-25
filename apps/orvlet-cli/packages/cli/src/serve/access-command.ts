// `orvlet serve users|groups …` and `orvlet serve devices link|unlink` (specs/serve-access-control.md).
// CLI only: the API never changes users, groups or permissions.
import { readFile } from "node:fs/promises";
import { AccessStore, USER_ROLES, type UserRole } from "./access-store.js";
import type { DevicesStore } from "./devices-store.js";
import { parseToken } from "./devices-store.js";

export const ACCESS_USAGE = `       orvlet serve users list | add <name> [--role admin|user|pending] | set-role <name> <role> | remove <name>
       orvlet serve groups list | add <name> | remove <name> | grant <group> <permission> | revoke <group> <permission>
                           | add-member <group> <user> | remove-member <group> <user>
       orvlet serve devices link <device id|name> <user> | unlink <device id|name>`;

interface Io {
  stdout: NodeJS.WritableStream;
}

function role(value: string | undefined): UserRole {
  if (!value || !(USER_ROLES as readonly string[]).includes(value)) throw new Error("A user role is admin, user or pending.");
  return value as UserRole;
}

export async function runUsersCommand(io: Io, access: AccessStore, argv: readonly string[]): Promise<number | undefined> {
  const [action, ...rest] = argv;
  if (action === "list") {
    const users = await access.listUsers();
    for (const user of users) io.stdout.write(`${user.name.padEnd(20)} ${user.role.padEnd(7)} ${user.groups.join(", ")}\n`);
    if (users.length === 0) io.stdout.write("No users. Devices keep their roles until one is linked to a user.\n");
    return 0;
  }
  if (action === "add" && rest[0]) {
    let userRole: UserRole = "pending";
    if (rest[1] === "--role") userRole = role(rest[2]);
    else if (rest[1] !== undefined) throw new Error(`Unknown option: ${rest[1]}`);
    const user = await access.addUser(rest[0], userRole);
    io.stdout.write(`Added ${user.name} (${user.role}).\n`);
    return 0;
  }
  if (action === "set-role" && rest[0]) {
    await access.setUserRole(rest[0], role(rest[1]));
    io.stdout.write(`${rest[0]} is now ${rest[1]}.\n`);
    return 0;
  }
  if (action === "remove" && rest[0]) {
    await access.removeUser(rest[0]);
    io.stdout.write(`Removed ${rest[0]}; its devices are no longer linked.\n`);
    return 0;
  }
  return undefined;
}

export async function runGroupsCommand(io: Io, access: AccessStore, argv: readonly string[]): Promise<number | undefined> {
  const [action, first, second] = argv;
  if (action === "list") {
    const groups = await access.listGroups();
    for (const group of groups)
      io.stdout.write(`${group.name}\n  members: ${group.members.join(", ") || "none"}\n  permissions: ${group.permissions.join(", ") || "none"}\n`);
    if (groups.length === 0) io.stdout.write("No groups.\n");
    return 0;
  }
  if (action === "add" && first) await access.addGroup(first);
  else if (action === "remove" && first) await access.removeGroup(first);
  else if (action === "grant" && first && second) io.stdout.write(`Granted ${await access.grant(first, second)} to ${first}.\n`);
  else if (action === "revoke" && first && second) await access.revoke(first, second);
  else if (action === "add-member" && first && second) await access.addMember(first, second);
  else if (action === "remove-member" && first && second) await access.removeMember(first, second);
  else return undefined;
  if (action !== "grant") io.stdout.write("Done.\n");
  return 0;
}

/** `devices link|unlink`; the Owner device can never be linked. */
export async function runDeviceLinkCommand(
  io: Io,
  devices: DevicesStore,
  access: AccessStore,
  argv: readonly string[],
): Promise<number | undefined> {
  const [action, idOrName, user] = argv;
  if ((action !== "link" || !idOrName || !user) && (action !== "unlink" || !idOrName)) return undefined;
  const device = (await devices.read()).devices.find((entry) => !entry.revokedAt && (entry.id === idOrName || entry.name === idOrName));
  if (!device) throw new Error(`No paired device ${idOrName}.`);
  if (action === "unlink") {
    const removed = await access.unlinkDevice(device.id);
    io.stdout.write(removed ? `${device.name} is no longer linked; its role alone applies.\n` : `${device.name} was not linked.\n`);
    return 0;
  }
  const ownerToken = await readFile(devices.ownerTokenPath, "utf8").then((text) => text.trim(), () => "");
  if (parseToken(ownerToken)?.deviceId === device.id) throw new Error("The Owner device cannot be linked to a user.");
  await access.linkDevice(device.id, user);
  io.stdout.write(`${device.name} is linked to ${user}; the user's role and groups now apply as well as the device role.\n`);
  return 0;
}
