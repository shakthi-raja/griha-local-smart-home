import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The shared workspace package ships TypeScript source (no build step).
  transpilePackages: ["@smarthome/shared"],
  reactStrictMode: true,
  poweredByHeader: false,
  // The floating dev badge overlaps the sidebar footer in screenshots.
  devIndicators: false,
};

export default nextConfig;
