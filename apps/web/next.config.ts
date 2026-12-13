import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // OpenNext builds the Worker separately via `opennextjs-cloudflare build`
  // (see open-next.config.ts + wrangler.jsonc). No wrapper needed here.
  reactStrictMode: true,
  async redirects() {
    return [
      { source: "/brand", destination: "/brand-studio", permanent: true },
      // Preserve previously shared domain-search URLs from the old homepage.
      ...["idea", "tlds", "count", "language", "mode", "endings"].map((key) => ({
        source: "/",
        // OpenNext 4's query matcher treats an omitted value as /(?:)/,
        // matching even absent keys. Require content so a plain / stays /.
        has: [{ type: "query" as const, key, value: ".+" }],
        destination: "/domain-search",
        permanent: false,
      })),
    ];
  },
};

export default nextConfig;
