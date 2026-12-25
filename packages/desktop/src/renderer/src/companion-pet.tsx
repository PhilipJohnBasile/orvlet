// Companion pet overlay page (specs/companion-pet-overlay.md). No service connection: it only reads
// the pet state Main pushes and tells Main when the pet is clicked.
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "@orvlet/ui/styles.css";
import { CompanionPetOverlay } from "@orvlet/ui";
import type { CompanionPetState } from "@orvlet/shared/companion-pet";

type Theme = "light" | "dim" | "dark" | "orvlet-light" | "orvlet-dim" | "orvlet-dark" | "system";

function applyTheme(): void {
  const saved = (localStorage.getItem("orvlet-theme") as Theme | null) ?? "system";
  const preferDimForSystemDark = localStorage.getItem("orvlet-prefer-dim-for-system-dark") === "true";
  const resolved =
    saved === "system"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
        ? preferDimForSystemDark
          ? "dim"
          : "dark"
        : "light"
      : saved === "dim" || saved === "orvlet-dim"
        ? "dim"
        : saved === "dark" || saved === "orvlet-dark"
          ? "dark"
          : "light";
  document.documentElement.classList.toggle("dark", resolved !== "light");
  document.documentElement.classList.toggle("theme-orvlet-light", resolved === "light");
  document.documentElement.classList.toggle("theme-orvlet-dim", resolved === "dim");
  document.documentElement.classList.toggle("theme-orvlet-dark", resolved === "dark");
  document.documentElement.setAttribute("data-theme-appearance", resolved);
}

applyTheme();
window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyTheme);

const bridge = window.orvlet;

function CompanionPetPage() {
  const [state, setState] = useState<CompanionPetState | null>(null);
  useEffect(() => {
    let disposed = false;
    void bridge.getCompanionPetState().then((next) => {
      if (!disposed && next) setState(next);
    });
    const dispose = bridge.onCompanionPetState((next) => setState(next));
    return () => {
      disposed = true;
      dispose();
    };
  }, []);
  return (
    <CompanionPetOverlay
      state={state}
      onActivate={() => bridge.activateCompanionPet("pet")}
      onOpenReply={() => bridge.activateCompanionPet("reply")}
      onSendQuickChat={(request) => bridge.sendCompanionPetMessage(request)}
    />
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<CompanionPetPage />);
