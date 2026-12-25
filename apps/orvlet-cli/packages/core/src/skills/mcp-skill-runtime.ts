import type { SkillLoadRequest, SkillOperationOptions, SkillPort } from "@orvlet/contracts";
import {
  DEFAULT_FIFO_READ_TIMEOUT_MS, dispatchPreSkillShellCommandHooks, parseMcpSkillIdentifier, preSkillShellCommandInputSchema,
  readFileOrFifoWithTimeout, resolveSlashMenuSkills, type PreSkillShellCommandInput,
  type PreSkillShellHookRegistration, type McpSkillDescriptor, type LocalSkillDescriptor,
} from "@orvlet/shared/cli-and-ops/mcp-skill-and-hooks";

export { resolveSlashMenuSkills };

/** Resolve an explicit slash invocation against this workspace's current catalog. */
export async function loadRuntimeSkill(port: SkillPort, request: SkillLoadRequest, options: SkillOperationOptions) {
  if (!request.name.startsWith("/")) return port.loadSkill(request, options);
  const name = request.name.replace(/^\//u, "");
  const parsed = parseMcpSkillIdentifier(name);
  if (!parsed.ok) throw new Error(parsed.reason);
  const catalog = await port.discoverSkills({ workingDirectory: request.workingDirectory, trace: request.trace }, options);
  const local: LocalSkillDescriptor[] = [];
  const remote: McpSkillDescriptor[] = [];
  for (const skill of catalog.skills) {
    const id = parseMcpSkillIdentifier(skill.qualifiedName ?? skill.name);
    if (!id.ok) continue;
    const { server, skill: shortName } = id.parsed;
    if (server) remote.push({ server, skill: shortName, description: skill.description });
    else local.push({ name: shortName, description: skill.description });
  }
  const resolution = resolveSlashMenuSkills(local, remote);
  if (resolution.collisions.some(item => item.qualifiedId === name)) throw new Error(`Ambiguous skill: ${name}.`);
  if (!resolution.entries.some(item => item.qualifiedId === name)) throw new Error(`Unknown skill: ${name}.`);
  const loaded = await port.loadSkill({ ...request, name }, options);
  if ((loaded.metadata.qualifiedName ?? loaded.metadata.name) !== name) throw new Error(`Skill identity changed: ${name}.`);
  return loaded;
}

/** The owner supplies its already permission-checked shell operation and trusted hook registrations. */
export async function runSkillShellCommand<T>(
  input: PreSkillShellCommandInput,
  hooks: readonly PreSkillShellHookRegistration[],
  execute: (command: PreSkillShellCommandInput) => Promise<T>,
): Promise<T> {
  const command = preSkillShellCommandInputSchema.parse(input);
  const verdict = await dispatchPreSkillShellCommandHooks(command, hooks.map(hook => ({
    ...hook, evaluate: (candidate, signal) => hook.evaluate(structuredClone(candidate), signal),
  })));
  if (!verdict.allowed) throw new Error(verdict.reason);
  return execute(command);
}

export function readSkillFile(path: string, options: { maxBytes?: number; timeoutMs?: number; signal?: AbortSignal } = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_FIFO_READ_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new RangeError("Invalid skill read timeout.");
  return readFileOrFifoWithTimeout(path, { ...options, timeoutMs: Math.min(timeoutMs, DEFAULT_FIFO_READ_TIMEOUT_MS) });
}
