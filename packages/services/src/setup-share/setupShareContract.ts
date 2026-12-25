// Browser-safe contract of the Local Host's Share my setup service (specs/share-my-setup.md). The
// implementation (setupShareService.ts) reads the user's files and must stay out of the browser entry.
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";
import type { OnboardingGuide } from "./onboardingGuide.js";
import type { SetupSharePlan } from "./setupShare.js";

export interface SetupShareTarget {
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface SetupShareItem {
  id: string;
  kind: "instructions" | "skill" | "mcp" | "hooks" | "permission-rules";
  label: string;
  detail?: string;
}

export interface ISetupShareService {
  listItems(target: SetupShareTarget): Promise<SetupShareItem[]>;
  plan(params: SetupShareTarget & { itemIds: string[]; name: string; description?: string }): Promise<SetupSharePlan>;
  write(params: SetupShareTarget & { itemIds: string[]; name: string; description?: string; destination: string }): Promise<{ folder: string }>;
  /**
   * A ramp-up guide for a teammate from this project's setup and usage (specs/app-ui-refresh-2026-10.md
   * §11). Nothing is written; the renderer shows it for review.
   */
  buildOnboardingGuide(target: SetupShareTarget): Promise<OnboardingGuide>;
  /** Saves the reviewed (possibly edited) Markdown to a file the user chose; never overwrites. */
  writeOnboardingGuide(params: { markdown: string; destination: string }): Promise<{ path: string }>;
  readSharedRules(params: { pluginRoot: string }): Promise<{ version: 1; allow: string[]; ask: string[]; deny: string[] } | null>;
}

export const ISetupShareService = createServiceDescriptor<ISetupShareService>(ServiceChannels.SetupShare);
