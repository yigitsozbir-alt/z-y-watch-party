import type { NextConfig } from "next";

const securityHeaders = [
  // Nobody may frame the room (clickjacking).
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  // YouTube embeds need the origin as referrer (error 153 without it), so keep the default policy.
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
];

const nextConfig: NextConfig = {
  // Test builds (fake YouTube + local transport) live in a separate folder.
  distDir: process.env.NEXT_DIST_DIR || ".next",
  cacheComponents: true,
  partialPrefetching: true,
  poweredByHeader: false,
  env: {
    // Always defined at build time, so test-only branches are compiled out of real builds.
    NEXT_PUBLIC_ZY_TEST_MODE: process.env.NEXT_PUBLIC_ZY_TEST_MODE === "1" ? "1" : "0",
    // ?debug=1&sync=v2: the build's commit (Vercel sets it while building; "" elsewhere), so the
    // two phones' panels can tell a different build apart. A public commit id, not a secret.
    NEXT_PUBLIC_ZY_BUILD: (process.env.VERCEL_GIT_COMMIT_SHA ?? "").replace(/[^0-9A-Za-z]/g, "").slice(0, 7),
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
