import type { Metadata } from "next";
import { ExplainView } from "@/components/views/explain-view";

export const metadata: Metadata = {
  title: "Why it happened",
  description: "Every decision traced back to sensor readings, rule evaluations and device acknowledgements.",
};

export default function ExplainabilityPage() {
  return <ExplainView />;
}
