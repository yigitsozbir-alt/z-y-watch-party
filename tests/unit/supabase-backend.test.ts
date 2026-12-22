import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TransportHandlers } from "../../src/lib/room/types";
import type { PlaybackState } from "../../src/lib/sync/engine";

/** What the real backend hands to supabase-js: the calls of the database functions, and what goes out on the channel. */
const calls = vi.hoisted(() => ({ rpc: [] as [string, Record<string, unknown>][], sent: [] as Record<string, unknown>[], row: null as Record<string, unknown> | null }));

vi.mock("@supabase/supabase-js", () => {
  const channel = {
    state: "joined",
    on: () => channel,
    subscribe: () => channel,
    send: async (m: Record<string, unknown>) => void calls.sent.push(m),
  };
  const query = { select: () => query, eq: () => query, maybeSingle: async () => ({ data: calls.row, error: null }) };
  return {
    createClient: () => ({
      auth: { getSession: async () => ({ data: { session: null } }) },
      rpc: async (name: string, args: Record<string, unknown>) => {
        calls.rpc.push([name, args]);
        return { error: null };
      },
      channel: () => channel,
      from: () => query,
    }),
  };
});

import { supabaseBackend } from "../../src/lib/supabase-backend";

/** a play of ?debug=1&sync=v2 with the sender's measured start */
const play: PlaybackState = {
  videoId: "dQw4w9WgXcQ",
  playing: true,
  pos: 40,
  at: 1_700_000_000_210.4,
  eventId: "e-1",
  by: "yigit",
  device: "dev-a",
  start: { ver: 3, kind: "afterSeek", lead: 883, learned: true, began: 1_700_000_000_300, heard: true },
};

const transport = () => supabaseBackend.createTransport({ userId: "u", slot: "yigit", name: "Yiğit" }, "dev-a");

beforeEach(() => {
  calls.rpc.length = calls.sent.length = 0;
  calls.row = null;
});

describe("the start note (?debug=1&sync=v2) and the database", () => {
  it("a play is saved with the six values zy_set_state takes; how the phone started is not among them", async () => {
    await transport().saveState(play);
    expect(calls.rpc).toEqual([
      [
        "zy_set_state",
        { p_room: "zy", p_video_id: "dQw4w9WgXcQ", p_playing: true, p_pos: 40, p_state_at: 1_700_000_000_210, p_event_id: "e-1" },
      ],
    ]);
  });

  it("it goes to the other phone on the channel, whole", async () => {
    const t = transport();
    t.connect({ onStatus: () => undefined } as unknown as TransportHandlers);
    await vi.waitFor(() => {
      t.sendState(play);
      expect(calls.sent.length).toBeGreaterThan(0);
    });
    expect(calls.sent[0]).toEqual({ type: "broadcast", event: "state", payload: play });
    expect(calls.rpc).toEqual([]);
  });

  it("a play read from the database has none, and does not say which phone it came from", async () => {
    calls.row = { video_id: "dQw4w9WgXcQ", playing: true, pos: 40, state_at: 1_700_000_000_210, event_id: "e-1" };
    expect(await transport().loadState()).toEqual({
      videoId: "dQw4w9WgXcQ",
      playing: true,
      pos: 40,
      at: 1_700_000_000_210,
      eventId: "e-1",
      by: "",
      device: "",
    });
  });
});
