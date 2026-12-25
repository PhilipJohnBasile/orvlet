import { TaskFolderLaunchPicker, type TaskFolderLaunchPickerProps } from "@/workspace/TaskFolderLaunchPicker.js";
import { TaskFolderRepoSections, type TaskFolderRepoSectionsProps } from "@/workspace/TaskFolderRepoSections.js";

export interface GitPaneTaskFolderSectionProps {
  launch: TaskFolderLaunchPickerProps;
  repositories?: TaskFolderRepoSectionsProps;
}

export function GitPaneTaskFolderSection({ launch, repositories }: GitPaneTaskFolderSectionProps) {
  return (
    <section aria-label="Multi-repository task folder" className="space-y-4 border-b border-border p-3">
      <TaskFolderLaunchPicker {...launch} />
      {repositories && <TaskFolderRepoSections {...repositories} />}
    </section>
  );
}
