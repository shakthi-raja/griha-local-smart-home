import Link from "next/link";
import { Compass } from "lucide-react";

export default function NotFound() {
  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center text-center">
      <span className="flex h-11 w-11 items-center justify-center rounded-xl border border-line text-[color:var(--lamp)]">
        <Compass className="h-5 w-5" strokeWidth={1.8} aria-hidden />
      </span>
      <p className="num mt-4 text-2xs uppercase tracking-[0.14em] text-subtle">404</p>
      <h1 className="mt-2 text-xl font-semibold text-fg">That page is not part of this room</h1>
      <p className="mt-2 max-w-[44ch] text-sm leading-6 text-muted">
        The address does not match any screen. The overview, devices, automations, assistant, explainability and
        analytics pages all live from the sidebar.
      </p>
      <Link href="/" className="btn-primary mt-5">
        Back to the overview
      </Link>
    </div>
  );
}
