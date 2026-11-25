import type { Metadata } from "next";
import { DashboardView } from "@/components/views/dashboard-view";

export const metadata: Metadata = {
  title: "Overview",
  description: "Live room conditions, device state and recent activity — served from the local server.",
};

export default function DashboardPage() {
  return <DashboardView />;
}
