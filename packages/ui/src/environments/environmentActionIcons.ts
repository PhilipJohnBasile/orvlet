// Icons for environment actions, shared by the header bar and the panel.
import { Bug, FlaskConical, Globe, Hammer, Play, Wrench, type LucideIcon } from "lucide-react";
import type { ProjectEnvironmentActionIcon } from "@orvlet/shared";

export const ENVIRONMENT_ACTION_ICONS: Record<ProjectEnvironmentActionIcon, LucideIcon> = {
  run: Play,
  test: FlaskConical,
  build: Hammer,
  debug: Bug,
  tool: Wrench,
  globe: Globe,
};
