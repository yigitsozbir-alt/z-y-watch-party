"use client";

import type { Backend } from "./room/types";

let cached: Promise<Backend> | null = null;

/** Supabase in real builds; an in-browser fake only in NEXT_PUBLIC_ZY_TEST_MODE=1 builds. */
export function getBackend(): Promise<Backend> {
  if (!cached) {
    // Inline check (not TEST_MODE) so the bundler drops the test backend from real builds.
    cached =
      process.env.NEXT_PUBLIC_ZY_TEST_MODE === "1"
      ? import("./test-mode/local-backend").then((m) => m.localBackend)
      : import("./supabase-backend").then((m) => m.supabaseBackend);
  }
  return cached;
}
