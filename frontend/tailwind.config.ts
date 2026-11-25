import type { Config } from "tailwindcss";

/**
 * Griha design tokens live as CSS custom properties in src/app/globals.css so
 * the dark/light themes swap without Tailwind rebuilds. This config only maps
 * them into utility names.
 */
const config: Config = {
  darkMode: "class",
  content: ["./src/**/*.{ts,tsx,mdx}"],
  theme: {
    extend: {
      colors: {
        bg: "var(--bg)",
        "bg-soft": "var(--bg-soft)",
        panel: "var(--panel)",
        raised: "var(--raised)",
        line: "var(--line)",
        "line-strong": "var(--line-strong)",
        fg: "var(--fg)",
        muted: "var(--muted)",
        subtle: "var(--subtle)",
        lamp: "var(--lamp)",
        "lamp-strong": "var(--lamp-strong)",
        "lamp-ink": "var(--lamp-ink)",
        sage: "var(--sage)",
        "sage-ink": "var(--sage-ink)",
        clay: "var(--clay)",
        straw: "var(--straw)",
        iris: "var(--iris)",
        sky: "var(--sky)",
      },
      fontFamily: {
        sans: ["var(--font-sans)", "ui-sans-serif", "system-ui", "sans-serif"],
        mono: ["var(--font-mono)", "ui-monospace", "SFMono-Regular", "monospace"],
      },
      fontSize: {
        "2xs": ["0.6875rem", { lineHeight: "1rem", letterSpacing: "0.01em" }],
        "xs": ["0.75rem", { lineHeight: "1.125rem" }],
        "sm": ["0.8125rem", { lineHeight: "1.25rem" }],
        "base": ["0.9375rem", { lineHeight: "1.5rem" }],
        "md": ["1.0625rem", { lineHeight: "1.6rem" }],
        "lg": ["1.25rem", { lineHeight: "1.75rem" }],
        "xl": ["1.5rem", { lineHeight: "1.875rem" }],
        "2xl": ["1.75rem", { lineHeight: "2.125rem" }],
        "3xl": ["2.125rem", { lineHeight: "2.5rem" }],
      },
      borderRadius: {
        panel: "0.875rem",
      },
      boxShadow: {
        panel: "0 1px 0 0 var(--hairline), 0 18px 40px -28px var(--shadow)",
        pop: "0 24px 60px -20px var(--shadow), 0 2px 8px -2px var(--shadow)",
        knob: "0 1px 3px 0 var(--shadow)",
      },
      transitionTimingFunction: {
        out: "cubic-bezier(0.16, 1, 0.3, 1)",
      },
      keyframes: {
        "fade-up": {
          from: { opacity: "0", transform: "translateY(4px)" },
          to: { opacity: "1", transform: "translateY(0)" },
        },
        "pulse-dot": {
          "0%, 100%": { opacity: "1", transform: "scale(1)" },
          "50%": { opacity: "0.45", transform: "scale(0.86)" },
        },
        "spin-slow": {
          to: { transform: "rotate(360deg)" },
        },
        shimmer: {
          "100%": { transform: "translateX(100%)" },
        },
        "fade-in": {
          from: { opacity: "0" },
          to: { opacity: "1" },
        },
        "drawer-in": {
          from: { transform: "translateX(-100%)" },
          to: { transform: "translateX(0)" },
        },
      },
      animation: {
        "fade-up": "fade-up 280ms cubic-bezier(0.16, 1, 0.3, 1) both",
        "pulse-dot": "pulse-dot 2.4s ease-in-out infinite",
        "spin-slow": "spin-slow 3.2s linear infinite",
        shimmer: "shimmer 1.6s ease-in-out infinite",
        "fade-in": "fade-in 180ms ease-out both",
        "drawer-in": "drawer-in 220ms cubic-bezier(0.16, 1, 0.3, 1) both",
      },
    },
  },
  plugins: [],
};

export default config;
