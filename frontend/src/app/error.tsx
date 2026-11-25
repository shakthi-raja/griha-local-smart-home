"use client";

import Link from "next/link";
import { Home, RotateCcw } from "lucide-react";

export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center text-center">
      <p className="num text-2xs uppercase tracking-[0.14em] text-subtle">Something broke</p>
      <h1 className="mt-2 text-xl font-semibold text-fg">This screen could not render</h1>
      <p className="mt-2 max-w-[46ch] text-sm leading-6 text-muted">
        The local server is still running. Retry the screen, or head back to the overview — the room keeps working.
      </p>
      {error.digest ? <p className="num mt-2 text-2xs text-subtle">ref {error.digest}</p> : null}
      <div className="mt-5 flex items-center gap-2">
        <button type="button" className="btn-primary" onClick={reset}>
          <RotateCcw className="h-4 w-4" strokeWidth={1.9} aria-hidden />
          Try again
        </button>
        <Link href="/" className="btn-quiet">
          <Home className="h-4 w-4" strokeWidth={1.9} aria-hidden />
          Overview
        </Link>
      </div>
    </div>
  );
}
