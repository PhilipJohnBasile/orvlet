import { ORVLET_AGENT_PROVIDER, type OrvletProvider } from "@orvlet/shared";
import { AgentMonochromeIcon } from "@/components/ui/AgentMonochromeIcon.js";

export function renderProviderCliIcon(_provider: OrvletProvider = ORVLET_AGENT_PROVIDER, className?: string) {
  // The Orvlet agent is the only provider; its icon is the Orvlet mark in the surrounding text color.
  return <AgentMonochromeIcon className={className} />;
}
