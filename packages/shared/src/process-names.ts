const ORVLET_PROCESS_PREFIX = "orvlet";
const MAX_PROCESS_NAME_SEGMENT_LENGTH = 24;

function sanitizeProcessNameSegment(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }

  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!normalized) {
    return null;
  }

  return normalized.slice(0, MAX_PROCESS_NAME_SEGMENT_LENGTH);
}

function joinOrvletProcessName(...segments: Array<string | null | undefined>): string {
  const sanitizedSegments = segments
    .map((segment) => sanitizeProcessNameSegment(segment))
    .filter((segment): segment is string => Boolean(segment));
  return [ORVLET_PROCESS_PREFIX, ...sanitizedSegments].join("-");
}

function pickWorkspaceTag(workspacePath: string | null | undefined): string | undefined {
  const trimmedPath = workspacePath?.trim();
  if (!trimmedPath) {
    return undefined;
  }

  const parts = trimmedPath.split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) ?? trimmedPath;
}

export function formatOrvletMainProcessName(): string {
  return joinOrvletProcessName("main");
}

export function formatOrvletGpuProcessName(): string {
  return joinOrvletProcessName("gpu");
}

export function formatOrvletHostProcessName(label?: string): string {
  return joinOrvletProcessName("host", label);
}

export function formatOrvletRendererProcessName(windowTitle?: string): string {
  const normalizedTitle = windowTitle?.trim();
  if (!normalizedTitle || normalizedTitle === "Orvlet") {
    return joinOrvletProcessName("renderer", "main");
  }

  if (normalizedTitle === "Resource Manager") {
    return joinOrvletProcessName("renderer", "resource-manager");
  }

  const remoteWindowPrefix = "Orvlet - ";
  if (normalizedTitle.startsWith(remoteWindowPrefix)) {
    return joinOrvletProcessName(
      "renderer",
      "remote",
      normalizedTitle.slice(remoteWindowPrefix.length),
    );
  }

  return joinOrvletProcessName("renderer", normalizedTitle);
}

export function formatOrvletAgentProcessName(provider: string, workspacePath?: string): string {
  return joinOrvletProcessName("agent", provider, pickWorkspaceTag(workspacePath));
}

export function formatOrvletUtilityProcessName(name?: string, type = "utility"): string {
  return joinOrvletProcessName(type, name);
}
