import { Activity, FileText, GitCommitHorizontal, List, ShieldCheck, Target, type LucideIcon } from "lucide-react";

export type AutomationScheduledTemplateIconName = "target" | "activity" | "file" | "list" | "shield" | "git";

const TEMPLATE_ICONS: Record<AutomationScheduledTemplateIconName, LucideIcon> = {
  target: Target,
  activity: Activity,
  file: FileText,
  list: List,
  shield: ShieldCheck,
  git: GitCommitHorizontal,
};

export function AutomationScheduledTemplateIcon({
  className,
  name,
}: {
  className?: string;
  name: AutomationScheduledTemplateIconName;
}) {
  const Icon = TEMPLATE_ICONS[name];
  return (
    <Icon
      aria-hidden="true"
      className={className}
      data-automation-template-icon={name}
      size={16}
      strokeWidth={2}
    />
  );
}
