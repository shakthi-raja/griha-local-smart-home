import type { Metadata } from "next";
import { DevicesView } from "@/components/views/devices-view";

export const metadata: Metadata = {
  title: "Devices",
  description: "Control the three lights and the ceiling fan, individually or as quick scenes.",
};

export default function DevicesPage() {
  return <DevicesView />;
}
