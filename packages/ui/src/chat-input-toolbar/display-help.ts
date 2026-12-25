import type { OrvletProvider } from "@orvlet/shared";

export const ORVLET_MODE_OPTION_LABEL_IDS: Record<OrvletProvider, Record<string, string>> = {
  orvlet: {
    build: "mode.label.agent.build",
    edit: "mode.label.agent.edit",
    plan: "mode.label.agent.plan",
    yolo: "mode.label.agent.yolo",
    turbo: "mode.label.agent.turbo",
  },
};

export const ORVLET_MODE_OPTION_DESCRIPTION_IDS: Record<OrvletProvider, Record<string, string>> = {
  orvlet: {
    build: "mode.description.agent.build",
    edit: "mode.description.agent.edit",
    plan: "mode.description.agent.plan",
    yolo: "mode.description.agent.yolo",
    turbo: "mode.description.agent.turbo",
  },
};
