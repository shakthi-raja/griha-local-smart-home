import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The shared workspace package ships TypeScript source (no build step).
  transpilePackages: ["@smarthome/shared"],
  reactStrictMode: true,
  poweredByHeader: false,
  // The floating dev badge overlaps the sidebar footer in screenshots.
  devIndicators: false,
  // Development server is sometimes exposed through an HTTPS tunnel (phone
  // microphone testing). Next blocks cross-origin dev/HMR requests from
  // unknown hosts unless they are listed here.
  allowedDevOrigins: [
    "griha.srspace.dev",
    "*.trycloudflare.com",
    "localhost",
    "127.0.0.1",
  ],
  // Same-origin API proxy: the browser (PC or phone through an HTTPS tunnel)
  // calls /api/... on this Next server, which forwards to the local backend.
  // This keeps phone access working without CORS/SameSite surprises and lets a
  // single HTTPS tunnel on port 3000 cover both the UI and the API.
  async rewrites() {
    const apiPort = process.env.API_PORT ?? "8000";
    return [{ source: "/api/:path*", destination: `http://127.0.0.1:${apiPort}/api/:path*` }];
  },
};

export default nextConfig;
