import type { Metadata } from "next";
import { AssistantView } from "@/components/views/assistant-view";

export const metadata: Metadata = {
  title: "Assistant",
  description: "Ask the on-device assistant to control devices, create rules or explain decisions.",
};

export default function AssistantPage() {
  return <AssistantView />;
}
