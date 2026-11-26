import type { Metadata } from "next";
import { AutomationsView } from "@/components/views/automations-view";

export const metadata: Metadata = {
  title: "Automations",
  description: "Automation rules with their conditions, decision log and enable/disable controls.",
};

export default function AutomationsPage() {
  return <AutomationsView />;
}
