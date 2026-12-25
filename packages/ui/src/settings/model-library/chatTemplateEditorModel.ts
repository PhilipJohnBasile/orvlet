import {
  orvletChatTemplateEditSchema,
  type OrvletChatTemplateView,
} from "@orvlet/shared/orvlet-engine-templates";

export function chatTemplateDraft(view: OrvletChatTemplateView) {
  return {
    default: view.overrides.default ?? view.installed.default ?? "",
    tool_use: view.overrides.tool_use ?? view.installed.tool_use ?? "",
  };
}

export function chatTemplateEdit(
  view: OrvletChatTemplateView,
  draft: ReturnType<typeof chatTemplateDraft>,
) {
  return orvletChatTemplateEditSchema.safeParse({
    expectedRevision: view.revision,
    baseFingerprint: view.baseFingerprint,
    overrides: {
      ...(draft.default && draft.default !== view.installed.default
        ? { default: draft.default }
        : {}),
      ...(draft.tool_use && draft.tool_use !== view.installed.tool_use
        ? { tool_use: draft.tool_use }
        : {}),
    },
  });
}
