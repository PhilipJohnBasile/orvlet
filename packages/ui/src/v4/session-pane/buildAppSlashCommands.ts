// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure app slash-command catalog builder for SessionPane (row 3494).

import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import type { AppSlashCommand } from "@/slashCommandHelpers.js";
import { createWelcomeSlashCommand } from "@/onboarding/welcomeSlashCommand.js";
import { MULTI_AGENT_APP_COMMANDS } from "@/v4/multiAgentSlashCommands.js";

export interface BuildAppSlashCommandsInput {
  sessionId: string | null;
  intl: IntlInstance;
  cliSlashCommandNames: ReadonlySet<string>;
  manageSlashCommands: readonly AppSlashCommand[];
  sideAppSlashCommands: readonly AppSlashCommand[] | undefined;
  continuationAppCommands: readonly AppSlashCommand[];
  taskLoopAppCommands: readonly AppSlashCommand[];
  learnAppCommands: readonly AppSlashCommand[];
  phoneControlAppCommands: readonly AppSlashCommand[];
  collabCommands: readonly AppSlashCommand[];
  reviewSlashAppCommands: readonly AppSlashCommand[];
  agentSwitchAppCommands: readonly AppSlashCommand[];
  pluginPanelAppCommands: readonly AppSlashCommand[];
  coreSlashAppCommands: readonly AppSlashCommand[];
  presetAppCommands: readonly AppSlashCommand[];
  promptTemplateAppCommands: readonly AppSlashCommand[];
  sessionRecapAppCommands: readonly AppSlashCommand[];
  taskColorAppCommands: readonly AppSlashCommand[];
  taskNameAppCommands: readonly AppSlashCommand[];
  councilSlashCommandAvailable: boolean;
  voiceSlashCommandAvailable: boolean;
  costSlashCommandAvailable: boolean;
  sessionInfoSlashCommandAvailable: boolean;
  resumeSlashCommandAvailable: boolean;
  voiceToggleRef: MutableRefObject<() => void>;
  sendCompressionCommandRef: MutableRefObject<(command: "/compact" | "/clear") => void>;
  requestOnboardingDialog: () => void;
  setContextDialogOpen: Dispatch<SetStateAction<boolean>>;
  setDoctorDialogOpen: Dispatch<SetStateAction<boolean>>;
  setCostDialogOpen: Dispatch<SetStateAction<boolean>>;
  setSessionInfoDialogOpen: Dispatch<SetStateAction<boolean>>;
  setResumeDialogOpen: Dispatch<SetStateAction<boolean>>;
  openLastModelRequest: () => void;
  openProviderRateLimits: () => void;
}

export function buildAppSlashCommands(
  input: BuildAppSlashCommandsInput,
): AppSlashCommand[] | undefined {
  const {
    sessionId,
    intl,
    cliSlashCommandNames,
    manageSlashCommands,
    sideAppSlashCommands,
    continuationAppCommands,
    taskLoopAppCommands,
    learnAppCommands,
    phoneControlAppCommands,
    collabCommands,
    reviewSlashAppCommands,
    agentSwitchAppCommands,
    pluginPanelAppCommands,
    coreSlashAppCommands,
    presetAppCommands,
    promptTemplateAppCommands,
    sessionRecapAppCommands,
    taskColorAppCommands,
    taskNameAppCommands,
    councilSlashCommandAvailable,
    voiceSlashCommandAvailable,
    costSlashCommandAvailable,
    sessionInfoSlashCommandAvailable,
    resumeSlashCommandAvailable,
    voiceToggleRef,
    sendCompressionCommandRef,
    requestOnboardingDialog,
    setContextDialogOpen,
    setDoctorDialogOpen,
    setCostDialogOpen,
    setSessionInfoDialogOpen,
    setResumeDialogOpen,
    openLastModelRequest,
    openProviderRateLimits,
  } = input;

  const commands: AppSlashCommand[] = [
    ...manageSlashCommands,
    ...(sideAppSlashCommands ?? []),
    ...continuationAppCommands,
    ...taskLoopAppCommands,
    ...learnAppCommands,
    ...phoneControlAppCommands,
    ...collabCommands,
    ...reviewSlashAppCommands,
    ...agentSwitchAppCommands,
    ...pluginPanelAppCommands,
    ...coreSlashAppCommands,
    ...presetAppCommands,
    ...promptTemplateAppCommands,
    ...sessionRecapAppCommands,
    ...taskColorAppCommands,
    ...taskNameAppCommands,
  ];
  if (councilSlashCommandAvailable) {
    commands.push({
      value: "council",
      description: "Convene a multi-model council on a prompt or this conversation",
      keywords: ["council", "deliberation", "verdict", "rubric", "review", "red-team", "compare"],
      insertText: "/council ",
      run: () => {},
    });
  }
  if (voiceSlashCommandAvailable) {
    commands.push({
      value: "voice",
      description: "Talk with this task hands-free (voice mode)",
      keywords: ["voice", "talk", "speak", "conversation", "hands-free", "microphone"],
      run: () => voiceToggleRef.current(),
    });
  }
  commands.push(createWelcomeSlashCommand(requestOnboardingDialog));
  commands.push(
    {
      value: "context",
      description: intl.formatMessage({ id: "chat.slash.app.context.description" }),
      keywords: ["context", "tokens", "window", "usage"],
      run: () => setContextDialogOpen(true),
    },
    {
      value: "doctor",
      description: intl.formatMessage({ id: "chat.slash.app.doctor.description" }),
      keywords: ["doctor", "check", "diagnose", "health", "setup"],
      run: () => setDoctorDialogOpen(true),
    },
  );
  if (sessionId) {
    commands.push({
      value: "clear",
      description: "Start a fresh provider context window while keeping transcript history",
      keywords: ["clear", "reset", "fresh", "context", "new", "session"],
      run: () => sendCompressionCommandRef.current("/clear"),
    });
    commands.push({
      value: "request",
      description: intl.formatMessage({ id: "chat.slash.app.request.description" }),
      keywords: ["request", "prompt", "inspect", "debug", "model"],
      run: openLastModelRequest,
    });
    commands.push({
      value: "limits",
      description: intl.formatMessage({ id: "chat.slash.app.limits.description" }),
      keywords: ["limits", "rate", "quota", "reset", "usage", "429"],
      run: openProviderRateLimits,
    });
  }
  commands.push({
    value: "withhold",
    description: "Withhold tools from the next message",
    keywords: ["withhold", "withheld", "tools", "deny", "disable", "turn"],
    insertText: "/withhold ",
    run: () => {},
  });
  for (const command of MULTI_AGENT_APP_COMMANDS) {
    if (cliSlashCommandNames.has(command.value)) continue;
    commands.push({
      value: command.value,
      description: command.description,
      keywords: command.keywords,
      insertText: command.insertText,
      run: () => {},
    });
  }
  if (costSlashCommandAvailable) {
    commands.push({
      value: "cost",
      description: intl.formatMessage({ id: "chat.slash.app.cost.description" }),
      keywords: ["cost", "price", "tokens", "usage", "budget"],
      run: () => setCostDialogOpen(true),
    });
  }
  if (sessionInfoSlashCommandAvailable) {
    commands.push({
      value: "session",
      description: intl.formatMessage({ id: "chat.slash.app.session.description" }),
      keywords: ["session", "info", "id", "messages", "file", "tokens", "cost"],
      run: () => setSessionInfoDialogOpen(true),
    });
  }
  if (resumeSlashCommandAvailable) {
    commands.push({
      value: "resume",
      description: intl.formatMessage({ id: "chat.slash.app.resume.description" }),
      keywords: ["resume", "continue", "session", "cli", "terminal", "branch"],
      run: () => setResumeDialogOpen(true),
    });
  }
  return commands.length > 0 ? commands : undefined;
}
