"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ServerClock } from "@/lib/clock";
import { isSlot, partnerOf } from "@/lib/config";
import { DebugLog, debugSettings } from "@/lib/debug/measure";
import { deviceId, newId } from "@/lib/ids";
import type {
  Backend,
  ChatMessage,
  ConnectionStatus,
  Member,
  MemberInfo,
  PresenceEntry,
  Reaction,
  RoomTransport,
} from "@/lib/room/types";
import { SyncEngine, TICK_MS, isNewer, type EngineDebugInfo, type EngineSnapshot, type PlaybackState } from "@/lib/sync/engine";

export const REACTIONS = ["❤️", "😍", "🥰", "😂", "😮", "😢", "🔥", "👏"] as const;
const REACTION_SET = new Set<string>(REACTIONS);

export type FloatingReaction = Reaction & { x: number; sway: number };

function parseChat(p: unknown): ChatMessage | null {
  if (!p || typeof p !== "object") return null;
  const m = p as Record<string, unknown>;
  if (typeof m.id !== "string" || m.id.length > 64) return null;
  if (!isSlot(m.slot)) return null;
  if (typeof m.body !== "string" || m.body.length === 0 || m.body.length > 1000) return null;
  const createdAt = typeof m.createdAt === "string" && !Number.isNaN(Date.parse(m.createdAt)) ? m.createdAt : new Date().toISOString();
  return { id: m.id, slot: m.slot, body: m.body, createdAt, status: "sent" };
}

function parseReaction(p: unknown): Reaction | null {
  if (!p || typeof p !== "object") return null;
  const r = p as Record<string, unknown>;
  if (typeof r.id !== "string" || r.id.length > 64 || !isSlot(r.slot)) return null;
  if (typeof r.emoji !== "string" || !REACTION_SET.has(r.emoji)) return null;
  return { id: r.id, emoji: r.emoji, slot: r.slot };
}

const RANK = { failed: 0, sending: 1, sent: 2 } as const;

export function mergeMessages(prev: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const byId = new Map(prev.map((m) => [m.id, m]));
  for (const m of incoming) {
    const old = byId.get(m.id);
    if (!old || RANK[m.status ?? "sent"] >= RANK[old.status ?? "sent"]) byId.set(m.id, { ...old, ...m });
  }
  return [...byId.values()]
    .sort((a, b) => (a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt < b.createdAt ? -1 : 1))
    .slice(-300);
}

interface Core {
  device: string;
  transport: RoomTransport;
  clock: ServerClock;
  engine: SyncEngine;
  /** ?debug=1 measurements, null otherwise */
  debug: DebugLog | null;
}

/** Plain objects only — nothing connects until the effect below runs. */
function createCore(backend: Backend, member: Member, onSnapshot: (s: EngineSnapshot) => void): Core {
  const device = deviceId();
  const transport = backend.createTransport(member, device);
  const clock = new ServerClock(() => transport.serverNow());
  // The room renders only in the browser (after sign-in), so the URL can be read here.
  // ?p4=0 and ?sync=v2 count only together with ?debug=1: without it P4 always stays on
  // and the v2 start prototype stays off.
  const settings = debugSettings();
  let probe: () => EngineDebugInfo | null = () => null;
  const debug = settings.debug
    ? new DebugLog({
        device,
        slot: member.slot,
        newId,
        send: (m) => transport.sendDebug(m),
        srv: () => clock.now(),
        probe: () => probe(),
        build: process.env.NEXT_PUBLIC_ZY_BUILD ?? "",
      })
    : null;
  const engine = new SyncEngine({
    device,
    slot: member.slot,
    now: () => clock.now(),
    newId,
    publish: (s) => {
      transport.sendState(s);
      transport.saveState(s).catch(() => {
        /* offline: re-sent from onJoined once we are back */
      });
    },
    onChange: onSnapshot,
    hidden: () => typeof document !== "undefined" && document.visibilityState === "hidden",
    trace: debug ? debug.onTrace : undefined,
    ...(settings.p4 ? {} : { startComp: false }),
    // v2: the measured start of our own play goes out on the channel only, never to the database
    ...(settings.sync === "v2" ? { syncV2: true, announce: (s: PlaybackState) => transport.sendState(s) } : {}),
  });
  if (debug) probe = () => engine.debugInfo();
  // Test builds only (compiled out otherwise): lets the e2e suite read the engine.
  if (process.env.NEXT_PUBLIC_ZY_TEST_MODE === "1" && typeof window !== "undefined") (window as unknown as { __zyEngine?: SyncEngine }).__zyEngine = engine;
  return { device, transport, clock, engine, debug };
}

export function useRoom(backend: Backend, member: Member) {
  const [status, setStatus] = useState<ConnectionStatus>("connecting");
  const [presence, setPresence] = useState<PresenceEntry[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [members, setMembers] = useState<MemberInfo[]>([]);
  const [snapshot, setSnapshot] = useState<EngineSnapshot>({
    shared: null,
    ready: false,
    needsTap: false,
    unlockTried: false,
    lastDrift: null,
    corrections: 0,
  });
  const [reactions, setReactions] = useState<FloatingReaction[]>([]);
  // Nothing is timed (no player, no state applied) before the first clock sync.
  const [clockReady, setClockReady] = useState(false);
  // Room is keyed by user in ZyApp, so backend/member never change for this instance.
  const [core] = useState(() => createCore(backend, member, setSnapshot));
  const { engine } = core;
  const seenReactions = useRef(new Set<string>());
  const reactionTimes = useRef<number[]>([]);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());

  const showReaction = useCallback((r: Reaction) => {
    if (seenReactions.current.has(r.id)) return;
    seenReactions.current.add(r.id);
    if (seenReactions.current.size > 300) seenReactions.current.clear();
    const item: FloatingReaction = { ...r, x: 12 + Math.random() * 76, sway: Math.round((Math.random() - 0.5) * 70) };
    setReactions((prev) => [...prev.slice(-20), item]);
    const t = setTimeout(() => {
      timers.current.delete(t);
      setReactions((prev) => prev.filter((x) => x.id !== r.id));
    }, 2700);
    timers.current.add(t);
  }, []);

  useEffect(() => {
    const { device, transport, clock, engine: eng, debug } = core;
    let disposed = false;
    let online = false;

    // A state timed with an unsynced clock would put this phone seconds off, so
    // the clock is synced first and earlier broadcasts wait for it.
    let timed = false;
    const early: unknown[] = [];
    const firstSync = clock.sync(3).then(() => {
      if (disposed) return;
      timed = true;
      setClockReady(true);
      early.splice(0).forEach((p) => eng.applyRemote(p, "broadcast"));
    });
    let joins = 0;

    const persist = (s: PlaybackState) => {
      transport.saveState(s).catch(() => {
        /* offline: re-sent from onJoined once we are back */
      });
    };

    const refreshFromDb = async () => {
      try {
        const st = await transport.loadState();
        if (disposed) return;
        if (st) eng.applyRemote(st, "db");
        // A state we made while offline never reached the database: send it again.
        const mine = eng.shared;
        if (mine && mine.device === device && (!st || isNewer(mine, st))) {
          transport.sendState(mine);
          persist(mine);
        }
      } catch {
        /* next poll or reconnect will retry */
      }
    };

    transport.connect({
      onStatus: (s) => {
        online = s === "online";
        if (!disposed) setStatus(s);
      },
      onJoined: () => {
        void (async () => {
          await firstSync;
          if (joins++ > 0) await clock.sync(2); // a reconnect: the offset may have moved
          if (disposed) return;
          await refreshFromDb();
          transport.sendHello();
          try {
            const msgs = await transport.loadMessages(100);
            if (!disposed) setMessages((prev) => mergeMessages(prev, msgs));
          } catch {
            /* keep what we have */
          }
          try {
            const ms = await transport.loadMembers();
            if (!disposed) setMembers(ms);
          } catch {
            /* optional */
          }
          transport.touch().catch(() => undefined);
        })();
      },
      onState: (p) => {
        if (timed) eng.applyRemote(p, "broadcast");
        else if (early.length < 50) early.push(p);
      },
      onHello: () => {
        // A device (re)joined: tell it where we are, in case the database lags behind.
        const s = eng.shared;
        if (s) transport.sendState(s);
      },
      onChat: (p) => {
        const m = parseChat(p);
        if (m && !disposed) setMessages((prev) => mergeMessages(prev, [m]));
      },
      onReaction: (p) => {
        const r = parseReaction(p);
        if (r && !disposed) showReaction(r);
      },
      onPresence: (entries) => {
        if (!disposed) setPresence(entries);
      },
      onDebug: (p) => debug?.onMessage(p),
    });

    const tick = setInterval(() => eng.tick(), TICK_MS);
    const poll = setInterval(() => {
      if (document.visibilityState === "visible") void refreshFromDb();
    }, 15000);
    const touch = setInterval(() => transport.touch().catch(() => undefined), 60000);
    const resyncClock = setInterval(() => void clock.sync(2), 5 * 60000);
    // ?debug=1: round trip to the other phone (it answers only with the panel open too)
    const pinger = debug
      ? setInterval(() => {
          if (online && document.visibilityState === "visible") debug.ping();
        }, 2000)
      : undefined;

    const onVisibility = () => {
      if (eng.v2) debug?.onPage(document.visibilityState === "hidden"); // recorded in ?sync=v2 only
      if (document.visibilityState === "hidden") {
        eng.onHidden();
        return;
      }
      transport.ensureConnected();
      void (async () => {
        await clock.sync(2);
        await refreshFromDb();
        eng.resync();
      })();
    };
    const onOnline = () => transport.ensureConnected();
    const onOffline = () => setStatus("offline");
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) onVisibility(); // restored from the back/forward cache
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    window.addEventListener("pageshow", onPageShow);

    const pending = timers.current;
    return () => {
      disposed = true;
      clearInterval(tick);
      clearInterval(poll);
      clearInterval(touch);
      clearInterval(resyncClock);
      clearInterval(pinger);
      pending.forEach(clearTimeout);
      pending.clear();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("pageshow", onPageShow);
      eng.detach();
      void transport.disconnect();
    };
  }, [core, showReaction]);

  const sendMessage = useCallback(
    async (body: string, existingId?: string) => {
      const { transport, clock } = core;
      const text = body.trim().slice(0, 1000);
      if (!text) return;
      const id = existingId ?? newId();
      const now = clock.now();
      setMessages((prev) =>
        mergeMessages(
          prev.filter((m) => m.id !== id),
          [{ id, slot: member.slot, body: text, createdAt: new Date(now).toISOString(), status: "sending" }],
        ),
      );
      try {
        const saved = await transport.saveMessage(id, text);
        setMessages((prev) => mergeMessages(prev, [{ ...saved, status: "sent" }]));
        transport.sendChat({ ...saved, status: "sent" });
      } catch {
        setMessages((prev) => prev.map((m) => (m.id === id ? { ...m, status: "failed" } : m)));
      }
    },
    [core, member.slot],
  );

  const sendReaction = useCallback(
    (emoji: string) => {
      if (!REACTION_SET.has(emoji)) return;
      const now = Date.now();
      reactionTimes.current = reactionTimes.current.filter((t) => now - t < 2000);
      if (reactionTimes.current.length >= 8) return; // gentle rate limit
      reactionTimes.current.push(now);
      const r: Reaction = { id: newId(), emoji, slot: member.slot };
      showReaction(r);
      core.transport.sendReaction(r);
    },
    [core, member.slot, showReaction],
  );

  const partner = partnerOf(member.slot);
  const partnerOnline = presence.some((p) => p.slot === partner);
  const partnerInfo = members.find((m) => m.slot === partner) ?? null;

  return {
    engine,
    debug: core.debug,
    status,
    snapshot,
    clockReady,
    messages,
    reactions,
    partner,
    partnerOnline,
    partnerLastSeen: partnerInfo?.lastSeenAt ?? null,
    sendMessage,
    sendReaction,
  };
}
