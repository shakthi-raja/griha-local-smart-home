"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChartLine,
  LayoutDashboard,
  Lightbulb,
  Menu,
  Moon,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Workflow,
  X,
} from "lucide-react";
import { api } from "@/lib/api";
import { cn, formatClock, formatUptime } from "@/lib/format";
import { useApiData } from "@/lib/use-api";
import { SourceBadge, StatusDot } from "@/components/ui";

/* ------------------------------------------------------------------ nav */

const NAV_ITEMS = [
  { href: "/", label: "Overview", icon: LayoutDashboard, description: "The room right now" },
  { href: "/devices", label: "Devices", icon: SlidersHorizontal, description: "Lights and fan" },
  { href: "/automations", label: "Automations", icon: Workflow, description: "Rules that act for you" },
  { href: "/assistant", label: "Assistant", icon: Sparkles, description: "Ask in plain language" },
  { href: "/explainability", label: "Why it happened", icon: Lightbulb, description: "Every decision, traced" },
  { href: "/analytics", label: "Analytics", icon: ChartLine, description: "History and usage" },
] as const;

function isActive(pathname: string, href: string): boolean {
  return href === "/" ? pathname === "/" : pathname.startsWith(href);
}

/* --------------------------------------------------------------- brand */

function GrihaMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 36 36" aria-hidden className={className}>
      <rect x="1" y="1" width="34" height="34" rx="10" style={{ fill: "var(--lamp)" }} />
      <path
        d="M11.5 26.5V18a6.5 6.5 0 0 1 13 0v8.5"
        fill="none"
        style={{ stroke: "var(--lamp-ink)" }}
        strokeWidth="2.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="18" cy="21.5" r="1.6" style={{ fill: "var(--lamp-ink)" }} />
    </svg>
  );
}

function Brand() {
  return (
    <Link href="/" className="flex items-center gap-2.5 rounded-lg focus-visible:outline-none" aria-label="Griha home">
      <GrihaMark className="h-9 w-9" />
      <span className="flex flex-col leading-none">
        <span className="text-[1.0625rem] font-semibold tracking-[-0.02em] text-fg">Griha</span>
        <span className="mt-1 text-2xs font-medium text-subtle">local smart room</span>
      </span>
    </Link>
  );
}

/* ------------------------------------------------------------- nav list */

function NavList({ pathname, onNavigate }: { pathname: string; onNavigate?: () => void }) {
  return (
    <ul className="flex flex-col gap-0.5">
      {NAV_ITEMS.map((item) => {
        const active = isActive(pathname, item.href);
        const Icon = item.icon;
        return (
          <li key={item.href}>
            <Link
              href={item.href}
              onClick={onNavigate}
              aria-current={active ? "page" : undefined}
              title={item.description}
              className={cn(
                "group flex h-10 items-center gap-3 rounded-lg pl-3 pr-2.5 text-sm transition-colors duration-150",
                active ? "bg-raised font-semibold text-fg" : "font-medium text-muted hover:bg-raised hover:text-fg",
              )}
            >
              <Icon
                className={cn("h-[18px] w-[18px] shrink-0", active ? "text-[color:var(--lamp)]" : "text-subtle group-hover:text-muted")}
                strokeWidth={1.8}
              />
              <span className="min-w-0 truncate">{item.label}</span>
              {active ? (
                <span aria-hidden className="ml-auto h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: "var(--lamp)" }} />
              ) : null}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

/* --------------------------------------------------------- sidebar footer */

function SidebarFooter({ source, uptime }: { source: "live" | "mock" | undefined; uptime: number | undefined }) {
  const live = source === "live";
  return (
    <div className="mt-auto space-y-4 border-t border-line pt-4">
      <div className="rounded-lg border border-line bg-panel px-3 py-2.5">
        <div className="flex items-center gap-2">
          <StatusDot tone={live ? "sage" : source === "mock" ? "straw" : "neutral"} pulse={live} />
          <span className="text-2xs font-semibold text-fg">
            {live ? "Local server up" : source === "mock" ? "Demo mode" : "Checking server"}
          </span>
          <span className="num ml-auto text-2xs text-subtle">{live && uptime ? formatUptime(uptime) : ""}</span>
        </div>
        <p className="mt-1.5 text-2xs leading-4 text-subtle">
          {live
            ? "MySQL · InfluxDB · MQTT on localhost"
            : source === "mock"
              ? "Backend unreachable — demo fixtures in use"
              : "Probing localhost:8000…"}
        </p>
      </div>
      <p className="flex items-start gap-2 px-1 text-2xs leading-4 text-subtle">
        <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[color:var(--sage)]" strokeWidth={1.8} aria-hidden />
        No cloud, no accounts. Readings and rules stay on this machine.
      </p>
    </div>
  );
}

/* ----------------------------------------------------------------- clock */

function Clock() {
  const [time, setTime] = useState<string | null>(null);
  useEffect(() => {
    const update = () => setTime(formatClock(Date.now()));
    update();
    const timer = window.setInterval(update, 15_000);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <span className="num hidden text-xs tabular-nums text-muted sm:inline" aria-label="Current time">
      {time ?? "--:--"}
    </span>
  );
}

/* ---------------------------------------------------------- theme toggle */

function ThemeToggle() {
  const [dark, setDark] = useState(true);

  useEffect(() => {
    setDark(document.documentElement.classList.contains("dark"));
  }, []);

  const toggle = useCallback(() => {
    const next = !dark;
    setDark(next);
    document.documentElement.classList.toggle("dark", next);
    document.documentElement.style.colorScheme = next ? "dark" : "light";
    try {
      window.localStorage.setItem("griha-theme", next ? "dark" : "light");
    } catch {
      // Storage can be unavailable in private mode — the toggle still works.
    }
  }, [dark]);

  return (
    <button type="button" className="icon-btn" onClick={toggle} aria-label={dark ? "Switch to light theme" : "Switch to dark theme"}>
      {dark ? <Sun className="h-4 w-4" strokeWidth={1.9} aria-hidden /> : <Moon className="h-4 w-4" strokeWidth={1.9} aria-hidden />}
    </button>
  );
}

/* ------------------------------------------------------------ mobile nav */

function MobileNav({ onClose, source, uptime }: { onClose: () => void; source: "live" | "mock" | undefined; uptime: number | undefined }) {
  const pathname = usePathname();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = panelRef.current?.querySelectorAll<HTMLElement>('a[href], button:not([disabled])');
      if (!focusable || focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = overflow;
      previous?.focus();
    };
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 lg:hidden">
      <button type="button" aria-label="Close navigation" tabIndex={-1} onClick={onClose} className="absolute inset-0 h-full w-full bg-[color:var(--scrim)]" />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="Navigation"
        className="absolute inset-y-0 left-0 flex w-[19rem] max-w-[86vw] animate-drawer-in flex-col border-r border-line bg-bg-soft p-4 shadow-pop"
      >
        <div className="mb-6 flex items-center justify-between">
          <Brand />
          <button ref={closeRef} type="button" className="icon-btn" aria-label="Close navigation" onClick={onClose}>
            <X className="h-4 w-4" strokeWidth={2} aria-hidden />
          </button>
        </div>
        <nav aria-label="Main">
          <NavList pathname={pathname} onNavigate={onClose} />
        </nav>
        <SidebarFooter source={source} uptime={uptime} />
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ shell */

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [menuOpen, setMenuOpen] = useState(false);
  const { data: health, source } = useApiData("shell-health", () => api.health(), { refreshMs: 45_000 });

  useEffect(() => {
    setMenuOpen(false);
  }, [pathname]);

  const closeMenu = useCallback(() => setMenuOpen(false), []);

  return (
    <div className="min-h-dvh bg-bg lg:grid lg:grid-cols-[15.5rem_minmax(0,1fr)]">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[80] focus:rounded-lg focus:border focus:border-line focus:bg-raised focus:px-4 focus:py-2 focus:text-sm focus:text-fg focus:outline-none"
      >
        Skip to content
      </a>

      <aside className="sticky top-0 hidden h-dvh flex-col border-r border-line bg-bg-soft px-4 py-5 lg:flex">
        <Brand />
        <nav className="mt-8" aria-label="Main">
          <NavList pathname={pathname} />
        </nav>
        <SidebarFooter source={source} uptime={health?.uptime_s} />
      </aside>

      <div className="flex min-h-dvh min-w-0 flex-col">
        <header className="sticky top-0 z-30 flex h-[3.75rem] items-center gap-2 border-b border-line bg-bg px-4 sm:gap-3 sm:px-6 lg:px-8">
          <button type="button" className="icon-btn lg:hidden" aria-label="Open navigation" onClick={() => setMenuOpen(true)}>
            <Menu className="h-[18px] w-[18px]" strokeWidth={1.9} aria-hidden />
          </button>
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="text-sm font-semibold text-fg">Room 1</span>
            <span aria-hidden className="hidden text-xs text-subtle sm:inline">
              ·
            </span>
            <span className="hidden truncate text-xs text-subtle sm:inline">hostel block B</span>
          </div>
          <div className="ml-auto flex items-center gap-2 sm:gap-3">
            <SourceBadge source={source} className="hidden sm:inline-flex" />
            <Clock />
            <ThemeToggle />
          </div>
        </header>

        <main id="main" className="mx-auto w-full max-w-[78rem] flex-1 px-4 pb-20 pt-6 sm:px-6 sm:pt-8 lg:px-8">
          {children}
        </main>

        <footer className="mx-auto w-full max-w-[78rem] px-4 pb-6 sm:px-6 lg:px-8">
          <p className="border-t border-line pt-4 text-2xs leading-5 text-subtle">
            Griha runs entirely on this machine. No cloud calls, no accounts — sensor history, rules and the
            language model stay in the room.
          </p>
        </footer>
      </div>

      {menuOpen ? <MobileNav onClose={closeMenu} source={source} uptime={health?.uptime_s} /> : null}
    </div>
  );
}
