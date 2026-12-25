// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { ServiceChannels } from "@orvlet/shared";
import type { TextGeneratorConfig } from "@orvlet/shared/text-generators";
import { createServiceDescriptor } from "../descriptors.js";

export interface TextGeneratorTestOutcome {
  ok: boolean;
  latencyMs: number;
  reply?: string;
  model?: string;
  error?: string;
}

/** Renderer-facing Host RPC surface for testing configured text generators (specs/text-generators.md). */
export interface ITextGeneratorService {
  testGenerator(config: TextGeneratorConfig): Promise<TextGeneratorTestOutcome>;
}

export const ITextGeneratorService = createServiceDescriptor<ITextGeneratorService>(
  ServiceChannels.TextGenerator,
);
