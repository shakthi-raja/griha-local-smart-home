import type { Metadata } from "next";
import { AnalyticsView } from "@/components/views/analytics-view";

export const metadata: Metadata = {
  title: "Analytics",
  description: "Sensor history, device usage and room activity from the local databases.",
};

export default function AnalyticsPage() {
  return <AnalyticsView />;
}
