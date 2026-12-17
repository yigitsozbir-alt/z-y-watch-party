// Public, build-time configuration. Only NEXT_PUBLIC_* values may appear here:
// they are inlined into the browser bundle. Never put a secret in this file.

export type Slot = "yigit" | "zumra";

export const SLOTS: readonly Slot[] = ["yigit", "zumra"] as const;

export const ROOM_ID = "zy";

export const MEMBERS: Record<Slot, { name: string; initial: string; dative: string; email: string }> = {
  yigit: {
    name: "Yiğit",
    initial: "Y",
    dative: "Yiğit'e",
    email: process.env.NEXT_PUBLIC_ZY_YIGIT_EMAIL || "yigit@zy.example.com",
  },
  zumra: {
    name: "Zümra",
    initial: "Z",
    dative: "Zümra'ya",
    email: process.env.NEXT_PUBLIC_ZY_ZUMRA_EMAIL || "zumra@zy.example.com",
  },
};

export const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
// Publishable key first: Supabase retires the legacy anon key at the end of 2026.
export const SUPABASE_ANON_KEY =
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";

/** Local test build: fake YouTube player + in-browser transport. Never set this in production. */
export const TEST_MODE = process.env.NEXT_PUBLIC_ZY_TEST_MODE === "1";

export const IS_CONFIGURED = TEST_MODE || (SUPABASE_URL !== "" && SUPABASE_ANON_KEY !== "");

export function partnerOf(slot: Slot): Slot {
  return slot === "yigit" ? "zumra" : "yigit";
}

export function isSlot(v: unknown): v is Slot {
  return v === "yigit" || v === "zumra";
}
