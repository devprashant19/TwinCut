import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["@twincut/contracts"],
  redirects: async () => ["/demo", "/failover", "/faults", "/live"].map((source) => ({ source, destination: "/", permanent: false })),
};

export default nextConfig;
