"use client";

import { createClient, type RealtimeChannel, type SupabaseClient } from "@supabase/supabase-js";
import { MEMBERS, ROOM_ID, SUPABASE_ANON_KEY, SUPABASE_URL, isSlot, type Slot } from "./config";
import type { PlaybackState } from "./sync/engine";
import type {
  AuthApi,
  Backend,
  ChatMessage,
  Member,
  MemberInfo,
  PresenceEntry,
  RoomTransport,
  SignInResult,
  TransportHandlers,
} from "./room/types";

let client: SupabaseClient | null = null;

/** Browser client with the public (anon / publishable) key only. RLS does the guarding. */
function sb(): SupabaseClient {
  if (!client) {
    client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false,
        storageKey: "zy-auth",
      },
    });
  }
  return client;
}

function mapAuthError(err: { status?: number; code?: string; name?: string; message?: string }): string {
  const code = err.code ?? "";
  if (code === "invalid_credentials" || err.status === 400) return "Kod hatalı. Tekrar deneyin.";
  if (code === "over_request_rate_limit" || err.status === 429)
    return "Çok fazla deneme yapıldı. Birkaç dakika bekleyip tekrar deneyin.";
  if (code === "email_not_confirmed") return "Bu hesap henüz onaylanmamış.";
  if (err.name === "AuthRetryableFetchError" || err.status === 0)
    return "Bağlantı kurulamadı. İnternetini kontrol edip tekrar dene.";
  return "Giriş yapılamadı. Biraz sonra tekrar deneyin.";
}

async function currentMember(): Promise<Member | "not-member" | null> {
  const { data } = await sb().auth.getSession();
  const session = data.session;
  if (!session) return null;
  const { data: rows, error } = await sb().rpc("zy_whoami", { p_room: ROOM_ID });
  if (error) {
    // 401/JWT problems: the stored session is unusable, start over.
    if (/jwt|token|401|not authenticated/i.test(`${error.code} ${error.message}`)) {
      await sb().auth.signOut({ scope: "local" });
      return null;
    }
    throw new Error(error.message);
  }
  const row = Array.isArray(rows) ? rows[0] : rows;
  if (!row || !isSlot(row.slot)) return "not-member";
  return { userId: session.user.id, slot: row.slot, name: String(row.display_name ?? MEMBERS[row.slot as Slot].name) };
}

const auth: AuthApi = {
  currentMember,
  async signIn(slot: Slot, code: string): Promise<SignInResult> {
    const { error } = await sb().auth.signInWithPassword({ email: MEMBERS[slot].email, password: code });
    if (error) return { ok: false, error: mapAuthError(error) };
    let m: Member | "not-member" | null;
    try {
      m = await currentMember();
    } catch {
      return { ok: false, error: "Bağlantı kurulamadı. İnternetini kontrol edip tekrar dene." };
    }
    if (!m || m === "not-member" || m.slot !== slot) {
      await sb().auth.signOut({ scope: "local" });
      return { ok: false, error: "Bu hesap Z&Y odasına kayıtlı değil." };
    }
    return { ok: true, member: m };
  },
  async signOut() {
    await sb().auth.signOut({ scope: "local" });
  },
  onSignedOut(cb) {
    const { data } = sb().auth.onAuthStateChange((event) => {
      if (event === "SIGNED_OUT") cb();
    });
    return () => data.subscription.unsubscribe();
  },
};

function readPresence(ch: RealtimeChannel): PresenceEntry[] {
  const state = ch.presenceState() as Record<string, Array<{ slot?: unknown; device?: unknown }>>;
  const out: PresenceEntry[] = [];
  for (const metas of Object.values(state)) {
    for (const meta of metas) {
      if (isSlot(meta.slot) && typeof meta.device === "string") out.push({ slot: meta.slot, device: meta.device });
    }
  }
  return out;
}

function toMessage(r: { id: string; sender_slot: string; body: string; created_at: string }): ChatMessage | null {
  if (!isSlot(r.sender_slot)) return null;
  return { id: r.id, slot: r.sender_slot, body: r.body, createdAt: r.created_at, status: "sent" };
}

function createTransport(member: Member, device: string): RoomTransport {
  let handlers: TransportHandlers | null = null;
  let channel: RealtimeChannel | null = null;
  let closed = true;
  let attempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;

  async function open() {
    clearTimeout(retryTimer);
    if (closed || !handlers) return;
    const gen = ++generation;
    const old = channel;
    channel = null;
    if (old) await sb().removeChannel(old).catch(() => undefined);
    // Refreshes an expired access token before joining (private channels check it).
    await sb().auth.getSession().catch(() => undefined);
    if (closed || gen !== generation) return;

    handlers.onStatus(attempt > 0 ? "reconnecting" : "connecting");
    const ch = sb().channel(`room:${ROOM_ID}`, {
      config: {
        private: true,
        broadcast: { self: false, ack: false },
        presence: { key: device, enabled: true },
      },
    });
    channel = ch;
    const h = handlers;
    ch.on("broadcast", { event: "state" }, (m) => h.onState(m.payload))
      .on("broadcast", { event: "chat" }, (m) => h.onChat(m.payload))
      .on("broadcast", { event: "reaction" }, (m) => h.onReaction(m.payload))
      .on("broadcast", { event: "hello" }, (m) => h.onHello(m.payload))
      .on("broadcast", { event: "dbg" }, (m) => h.onDebug(m.payload))
      .on("presence", { event: "sync" }, () => h.onPresence(readPresence(ch)))
      .subscribe((status) => {
        if (channel !== ch || closed) return;
        if (status === "SUBSCRIBED") {
          attempt = 0;
          clearTimeout(retryTimer);
          h.onStatus("online");
          void ch.track({ slot: member.slot, device, at: Date.now() });
          h.onJoined();
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
          h.onStatus(typeof navigator !== "undefined" && navigator.onLine === false ? "offline" : "reconnecting");
          scheduleRetry();
        }
      });
  }

  function scheduleRetry() {
    clearTimeout(retryTimer);
    const delay = Math.min(15000, 1000 * 2 ** Math.min(attempt, 4)) + Math.floor(Math.random() * 400);
    attempt++;
    retryTimer = setTimeout(() => {
      // realtime-js may already have rejoined on its own
      if (!closed && channel?.state !== "joined") void open();
    }, delay);
  }

  function send(event: string, payload: unknown) {
    const ch = channel;
    if (!ch) return;
    void ch.send({ type: "broadcast", event, payload }).catch(() => undefined);
  }

  return {
    connect(h) {
      handlers = h;
      closed = false;
      attempt = 0;
      void open();
    },
    ensureConnected() {
      if (closed) return;
      if (!channel || channel.state !== "joined") {
        attempt = Math.max(attempt, 1);
        void open();
      }
    },
    async disconnect() {
      closed = true;
      clearTimeout(retryTimer);
      const ch = channel;
      channel = null;
      if (ch) {
        await ch.untrack().catch(() => undefined);
        await sb().removeChannel(ch).catch(() => undefined);
      }
    },
    sendState: (s) => send("state", s),
    sendChat: (m) => send("chat", m),
    sendReaction: (r) => send("reaction", r),
    sendHello: () => send("hello", { slot: member.slot, device }),
    sendDebug: (m) => send("dbg", m),

    async loadState(): Promise<PlaybackState | null> {
      const { data, error } = await sb()
        .from("room_state")
        .select("video_id, playing, pos, state_at, event_id")
        .eq("room_id", ROOM_ID)
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (!data || !data.video_id || !data.event_id) return null;
      return {
        videoId: data.video_id,
        playing: !!data.playing,
        pos: Number(data.pos) || 0,
        at: Number(data.state_at) || 0,
        eventId: String(data.event_id),
        by: "",
        device: "",
      };
    },
    async saveState(s) {
      const { error } = await sb().rpc("zy_set_state", {
        p_room: ROOM_ID,
        p_video_id: s.videoId,
        p_playing: s.playing,
        p_pos: s.pos,
        p_state_at: Math.round(s.at),
        p_event_id: s.eventId,
      });
      if (error) throw new Error(error.message);
    },
    async loadMessages(limit) {
      const { data, error } = await sb()
        .from("messages")
        .select("id, sender_slot, body, created_at")
        .eq("room_id", ROOM_ID)
        .order("created_at", { ascending: false })
        .limit(limit);
      if (error) throw new Error(error.message);
      return (data ?? [])
        .map(toMessage)
        .filter((m): m is ChatMessage => m !== null)
        .reverse();
    },
    async saveMessage(id, body) {
      const { data, error } = await sb()
        .from("messages")
        .insert({ id, room_id: ROOM_ID, body })
        .select("id, sender_slot, body, created_at")
        .single();
      if (error) {
        // Retried after a lost response: the first attempt was stored.
        if (error.code === "23505") {
          return { id, slot: member.slot, body, createdAt: new Date().toISOString(), status: "sent" };
        }
        throw new Error(error.message);
      }
      const m = toMessage(data);
      if (!m) throw new Error("unexpected row");
      return m;
    },
    async loadMembers(): Promise<MemberInfo[]> {
      const { data, error } = await sb()
        .from("room_members")
        .select("slot, display_name, last_seen_at")
        .eq("room_id", ROOM_ID);
      if (error) throw new Error(error.message);
      return (data ?? [])
        .filter((r) => isSlot(r.slot))
        .map((r) => ({ slot: r.slot as Slot, name: r.display_name, lastSeenAt: r.last_seen_at }));
    },
    async serverNow() {
      const { data, error } = await sb().rpc("zy_now_ms");
      if (error) throw new Error(error.message);
      const n = Number(data);
      if (!Number.isFinite(n)) throw new Error("bad server time");
      return n;
    },
    async touch() {
      await sb().rpc("zy_touch", { p_room: ROOM_ID });
    },
  };
}

export const supabaseBackend: Backend = { auth, createTransport };
