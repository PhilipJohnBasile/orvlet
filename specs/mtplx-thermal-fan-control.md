# MTPLX Thermal & Fan Control Specification

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Context
High-throughput local LLM execution on Apple Silicon generates significant sustained thermal output, which can lead to thermal throttling and dropped inference performance. MTPLX exposes thermal states and cooling policies to maintain sustained performance. In Orvlet, this capability provides non-intrusive thermal monitoring, cooling mode policies, and automatic inference pacing during thermal pressure.

## Architecture & Data Flow
1. **Thermal Schema & Modes (`packages/shared/src/mtplxThermalFanControl.ts`)**:
   - Thermal states: `nominal`, `fair`, `serious`, `critical`.
   - Cooling modes: `auto` (macOS default), `quiet` (restricted acoustic ceiling), `balanced` (adaptive), `performance` (proactive cooling for long inference runs).
   - Throttle safety policies: throttle action (`none`, `pace-inference`, `pause-generation`), trigger threshold, and cooldown delays.

2. **Thermal & Fan Service (`packages/services/src/models/mtplxThermalFanControlService.ts`)**:
   - Queries system thermal telemetry and reports current thermal headroom.
   - Manages user-configured cooling profile and safe throttling rules.
   - Executes pacing or pause directives when thermal state crosses configured thresholds to prevent hardware thermal stress.
   - Maintains an append-only audit log of thermal transitions and cooling mode activations.

3. **User Interface (`packages/ui/src/models/MtplxThermalFanControlDialog.tsx`)**:
   - Real-time thermal state indicator with status color coding.
   - Cooling mode selector (`auto`, `quiet`, `balanced`, `performance`).
   - Throttling safeguard controls with threshold sliders and audit history table.
