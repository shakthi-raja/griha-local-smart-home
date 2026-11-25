import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import Script from "next/script";
import "./globals.css";
import { AppShell } from "@/components/shell";
import { ToastProvider } from "@/components/ui/toast";

const sans = localFont({
  src: "./fonts/HankenGrotesk-Variable.woff2",
  weight: "300 800",
  style: "normal",
  variable: "--font-sans",
  display: "swap",
});

const mono = localFont({
  src: [
    { path: "./fonts/DMMono-Regular.woff2", weight: "400", style: "normal" },
    { path: "./fonts/DMMono-Medium.woff2", weight: "500", style: "normal" },
  ],
  variable: "--font-mono",
  display: "swap",
});

export const metadata: Metadata = {
  title: {
    default: "Griha — local smart room",
    template: "%s · Griha",
  },
  description:
    "A private, offline console for a smart room: live sensors, lights and fan, automation rules, and an explanation of why the room acted. Everything runs on the local server.",
  applicationName: "Griha",
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: [
    { media: "(prefers-color-scheme: dark)", color: "#0d1310" },
    { media: "(prefers-color-scheme: light)", color: "#f1f0e7" },
  ],
};

// Applies the saved theme before first paint so the shell never flashes.
const themeBootstrap = `(function(){try{var saved=localStorage.getItem("griha-theme");var dark=saved?saved==="dark":true;document.documentElement.classList.toggle("dark",dark);document.documentElement.style.colorScheme=dark?"dark":"light";}catch(e){document.documentElement.classList.add("dark");}})();`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable} dark`} suppressHydrationWarning>
      <head>
        <Script id="theme-bootstrap" strategy="beforeInteractive" dangerouslySetInnerHTML={{ __html: themeBootstrap }} />
      </head>
      <body className="bg-bg font-sans text-fg antialiased">
        <ToastProvider>
          <AppShell>{children}</AppShell>
        </ToastProvider>
      </body>
    </html>
  );
}
