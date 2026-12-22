"use client";

/**
 * TEST BUILDS ONLY (NEXT_PUBLIC_ZY_TEST_MODE=1).
 * Two tabs of the same browser profile talk over BroadcastChannel and share a
 * localStorage "database", so the full UI and sync logic can be exercised
 * end-to-end without Supabase. Going offline (navigator.onLine=false) cuts the
 * tab off from the bus and the "database", like a dropped connection.
 */

import { MEMBERS, isSlot, type Slot } from "../config";
import { isPlaybackState, type PlaybackState } from "../sync/engine";
import type {
  AuthApi,
  Backend,
  ChatMessage,
  Member,
  MemberInfo,
  PresenceEntry,
  RoomTransport,
  TransportHandlers,
} from "../room/types";

const BUS = "zy-test-bus";
const STATE_KEY = "zy-test-state";
const MSG_KEY = "zy-test-messages";
const SESSION_KEY = "zy-test-session";
export const TEST_CODE = "1234";

const signedOut = new Set<() => void>();

/** The "server" clock is the real wall clock, even if a test skews Date.now(). */
function realNow(): number {
  return Math.round(performance.timeOrigin + performance.now());
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function assertOnline() {
  if (typeof navigator !== "undefined" && navigator.onLine === false) throw new Error("offline");
}

const auth: AuthApi = {
  async currentMember() {
    const slot = sessionStorage.getItem(SESSION_KEY);
    return isSlot(slot) ? { userId: `test-${slot}`, slot, name: MEMBERS[slot].name } : null;
  },
  async signIn(slot: Slot, code: string) {
    await sleep(150);
    if (code !== TEST_CODE) return { ok: false, error: "Kod hatalı. Tekrar deneyin." };
    sessionStorage.setItem(SESSION_KEY, slot);
    return { ok: true, member: { userId: `test-${slot}`, slot, name: MEMBERS[slot].name } };
  },
  async signOut() {
    sessionStorage.removeItem(SESSION_KEY);
    signedOut.forEach((cb) => cb());
  },
  onSignedOut(cb) {
    signedOut.add(cb);
    return () => signedOut.delete(cb);
  },
};

function createTransport(member: Member, device: string): RoomTransport {
  let handlers: TransportHandlers | null = null;
  let bus: BroadcastChannel | null = null;
  let online = false;
  let closed = true;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const peers = new Map<string, { slot: Slot; seen: number }>();

  const post = (kind: string, payload: unknown) => {
    if (online && bus) bus.postMessage({ kind, from: device, payload });
  };

  const emitPresence = () => {
    const now = Date.now();
    for (const [d, p] of peers) if (now - p.seen > 2500) peers.delete(d);
    const list: PresenceEntry[] = online ? [{ slot: member.slot, device }] : [];
    for (const [d, p] of peers) list.push({ slot: p.slot, device: d });
    handlers?.onPresence(list);
  };

  const goOnline = () => {
    if (online || closed || !handlers) return;
    const h = handlers;
    bus = new BroadcastChannel(BUS);
    bus.onmessage = (e: MessageEvent) => {
      const msg = e.data as { kind?: string; from?: string; payload?: unknown };
      if (!online || !msg || msg.from === device) return;
      switch (msg.kind) {
        case "state":
          h.onState(msg.payload);
          break;
        case "chat":
          h.onChat(msg.payload);
          break;
        case "reaction":
          h.onReaction(msg.payload);
          break;
        case "hello":
          h.onHello(msg.payload);
          break;
        case "dbg":
          h.onDebug(msg.payload);
          break;
        case "presence": {
          const slot = (msg.payload as { slot?: unknown })?.slot;
          if (isSlot(slot) && msg.from) {
            peers.set(msg.from, { slot, seen: Date.now() });
            emitPresence();
          }
          break;
        }
        case "leave":
          if (msg.from) peers.delete(msg.from);
          emitPresence();
          break;
      }
    };
    online = true;
    h.onStatus("connecting");
    setTimeout(() => {
      if (!online) return;
      h.onStatus("online");
      post("presence", { slot: member.slot });
      emitPresence();
      h.onJoined();
    }, 150);
    heartbeat = setInterval(() => {
      post("presence", { slot: member.slot });
      emitPresence();
    }, 700);
  };

  const goOffline = () => {
    if (!online) return;
    post("leave", {});
    online = false;
    clearInterval(heartbeat);
    bus?.close();
    bus = null;
    peers.clear();
    handlers?.onStatus(navigator.onLine === false ? "offline" : "reconnecting");
    handlers?.onPresence([]);
  };

  const onOffline = () => goOffline();
  const onOnline = () => goOnline();

  return {
    connect(h) {
      handlers = h;
      closed = false;
      window.addEventListener("offline", onOffline);
      window.addEventListener("online", onOnline);
      if (navigator.onLine === false) h.onStatus("offline");
      else goOnline();
    },
    ensureConnected() {
      if (!closed && navigator.onLine !== false) goOnline();
    },
    async disconnect() {
      goOffline();
      closed = true;
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
    },
    sendState: (s) => post("state", s),
    sendChat: (m) => post("chat", m),
    sendReaction: (r) => post("reaction", r),
    sendHello: () => post("hello", { slot: member.slot, device }),
    sendDebug: (m) => post("dbg", m),

    async loadState() {
      assertOnline();
      await sleep(40);
      const row = readJson<object | null>(STATE_KEY, null);
      // like the real table, which does not know the phone a state came from
      const s: unknown = row && { ...row, by: "", device: "" };
      return isPlaybackState(s) ? s : null;
    },
    async saveState(s: PlaybackState) {
      assertOnline();
      await sleep(40);
      const cur = readJson<{ at: number } | null>(STATE_KEY, null);
      const at = Math.min(s.at, realNow() + 5000);
      // what this page saved, for the tests: everything it was handed
      const w = window as unknown as { __zySaved?: PlaybackState[] };
      (w.__zySaved ??= []).push({ ...s });
      // the columns zy_set_state writes; the start note (?debug=1&sync=v2) travels only in the broadcast
      const row = { videoId: s.videoId, playing: s.playing, pos: s.pos, at, eventId: s.eventId };
      if (!cur || cur.at <= at) localStorage.setItem(STATE_KEY, JSON.stringify(row));
    },
    async loadMessages(limit) {
      assertOnline();
      await sleep(40);
      return readJson<ChatMessage[]>(MSG_KEY, []).slice(-limit);
    },
    async saveMessage(id, body) {
      assertOnline();
      await sleep(60);
      const list = readJson<ChatMessage[]>(MSG_KEY, []);
      const existing = list.find((m) => m.id === id);
      if (existing) return existing;
      const msg: ChatMessage = { id, slot: member.slot, body, createdAt: new Date(realNow()).toISOString(), status: "sent" };
      list.push(msg);
      localStorage.setItem(MSG_KEY, JSON.stringify(list.slice(-500)));
      return msg;
    },
    async loadMembers(): Promise<MemberInfo[]> {
      assertOnline();
      return (["yigit", "zumra"] as const).map((slot) => ({
        slot,
        name: MEMBERS[slot].name,
        lastSeenAt: localStorage.getItem(`zy-test-seen-${slot}`),
      }));
    },
    async serverNow() {
      assertOnline();
      await sleep(15);
      return realNow();
    },
    async touch() {
      localStorage.setItem(`zy-test-seen-${member.slot}`, new Date(realNow()).toISOString());
    },
  };
}

export const localBackend: Backend = { auth, createTransport };
