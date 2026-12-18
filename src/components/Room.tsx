"use client";

import { useEffect, useRef, useState } from "react";
import { MEMBERS, type Slot } from "@/lib/config";
import type { Backend, ConnectionStatus, Member } from "@/lib/room/types";
import type { PlaybackState } from "@/lib/sync/engine";
import { formatTime } from "@/lib/youtube-url";
import { Wordmark } from "./Brand";
import Chat from "./Chat";
import Controls from "./Controls";
import { DebugChatSwitch } from "./DebugPanel";
import { CloseIcon, HeartIcon, LinkIcon, LogoutIcon, PlayIcon } from "./icons";
import Stage from "./Stage";
import { REACTIONS, useRoom } from "./useRoom";
import VideoForm from "./VideoForm";

/** Pins the app to the visual viewport (iOS keyboard) and reports whether the keyboard is open. */
function useVisualViewport(): boolean {
  const [keyboard, setKeyboard] = useState(false);
  useEffect(() => {
    const vv = window.visualViewport;
    const root = document.documentElement;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    if (!vv) {
      return () => {
        document.body.style.overflow = prevOverflow;
      };
    }
    let raf = 0;
    const update = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        if (vv.scale > 1.01) return; // pinch-zoom: leave the layout alone
        root.style.setProperty("--app-h", `${Math.round(vv.height)}px`);
        root.style.setProperty("--app-top", `${Math.round(vv.offsetTop)}px`);
        setKeyboard(window.innerHeight - vv.height > 140);
      });
    };
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    return () => {
      cancelAnimationFrame(raf);
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
      root.style.removeProperty("--app-h");
      root.style.removeProperty("--app-top");
      document.body.style.overflow = prevOverflow;
    };
  }, []);
  return keyboard;
}

function describeChange(prev: PlaybackState | null, next: PlaybackState): string | null {
  if (next.by !== "yigit" && next.by !== "zumra") return null;
  const who = MEMBERS[next.by as Slot].name;
  if (!prev || prev.videoId !== next.videoId) return `${who} yeni bir video açtı`;
  if (prev.playing !== next.playing) return next.playing ? `${who} oynattı` : `${who} durdurdu`;
  return `${who} ${formatTime(next.pos)} konumuna geçti`;
}

function lastSeenText(iso: string | null): string {
  if (!iso) return "çevrimdışı";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "çevrimdışı";
  const sameDay = new Date().toDateString() === d.toDateString();
  const time = d.toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" });
  return sameDay ? `son görülme ${time}` : `son görülme ${d.toLocaleDateString("tr-TR", { day: "numeric", month: "short" })} ${time}`;
}

const STATUS_TEXT: Record<Exclude<ConnectionStatus, "online">, string> = {
  connecting: "Bağlanıyor…",
  reconnecting: "Bağlantı koptu, yeniden bağlanıyor…",
  offline: "İnternet bağlantısı yok. Geri gelince otomatik bağlanacak.",
};

export default function Room({
  backend,
  member,
  onSignOut,
}: {
  backend: Backend;
  member: Member;
  onSignOut: () => void;
}) {
  const room = useRoom(backend, member);
  const { engine, snapshot, status } = room;
  const keyboard = useVisualViewport();
  const [titled, setTitled] = useState<{ videoId: string | null; title: string }>({ videoId: null, title: "" });
  const [changing, setChanging] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const prevShared = useRef<PlaybackState | null>(null);

  const shared = snapshot.shared;
  const videoId = shared?.videoId ?? null;
  const partnerName = MEMBERS[room.partner].name;

  // "Zümra durdurdu" style notices for actions that came from the other side.
  useEffect(() => {
    const prev = prevShared.current;
    prevShared.current = shared;
    if (!shared || shared.eventId === prev?.eventId || shared.by === member.slot) return;
    const text = describeChange(prev, shared);
    if (!text) return;
    setToast(text);
    const t = setTimeout(() => setToast(null), 2600);
    return () => clearTimeout(t);
  }, [shared, member.slot]);

  const title = titled.videoId === videoId ? titled.title : "";

  const people: Array<{ slot: Slot; online: boolean; sub: string }> = [
    { slot: member.slot, online: status === "online", sub: "sen" },
    {
      slot: room.partner,
      online: room.partnerOnline,
      sub: room.partnerOnline ? "çevrimiçi" : lastSeenText(room.partnerLastSeen),
    },
  ];

  return (
    <div
      className={`zy-app zy-backdrop flex flex-col lg:grid lg:grid-cols-[minmax(0,1fr)_400px] lg:grid-rows-[auto_minmax(0,1fr)] ${keyboard ? "zy-kb-open" : ""}`}
    >
      {/* Header */}
      <header
        className={`zy-safe-top flex items-center justify-between gap-3 px-4 pb-2 lg:col-span-2 lg:px-6 ${keyboard ? "max-lg:hidden" : ""}`}
      >
        <Wordmark size="sm" />
        <div className="flex items-center gap-1.5 sm:gap-3">
          {people.map((p) => (
            <div
              key={p.slot}
              className="flex items-center gap-2 rounded-full bg-white/[0.04] py-1 pl-1 pr-3 ring-1 ring-white/[0.06]"
              data-testid={`presence-${p.slot}`}
              data-online={p.online}
            >
              <span
                className={`relative flex h-7 w-7 items-center justify-center rounded-full font-display text-sm font-semibold ${
                  p.online ? "bg-wine-600 text-ivory" : "bg-night-700 text-dusk"
                }`}
              >
                {MEMBERS[p.slot].initial}
                <HeartIcon
                  filled={p.online}
                  className={`absolute -bottom-1 -right-1 h-3.5 w-3.5 ${p.online ? "text-wine-300" : "text-dusk"}`}
                />
              </span>
              <span className="leading-tight">
                <span className="block text-xs font-semibold text-ivory">{MEMBERS[p.slot].name}</span>
                <span className="block max-w-[6.5rem] truncate text-[0.65rem] text-mist">
                  {p.online ? (p.slot === member.slot ? "sen" : "çevrimiçi") : p.sub}
                </span>
              </span>
            </div>
          ))}
          <button
            type="button"
            onClick={onSignOut}
            aria-label="Çıkış yap"
            className="ml-1 flex h-9 w-9 items-center justify-center rounded-full text-mist transition hover:bg-white/5 hover:text-ivory"
          >
            <LogoutIcon className="h-5 w-5" />
          </button>
        </div>
      </header>

      {/* Player column */}
      <section className="flex shrink-0 flex-col gap-3 px-3 pb-2 lg:col-start-1 lg:row-start-2 lg:min-h-0 lg:overflow-y-auto lg:px-6 lg:pb-6">
        {status !== "online" && (
          <div
            className="flex items-center gap-2 rounded-xl bg-wine-950/80 px-3 py-2 text-xs text-wine-200 ring-1 ring-wine-700/40"
            role="status"
            data-testid="connection-banner"
          >
            <span className="zy-pulse-dot h-1.5 w-1.5 rounded-full bg-wine-400" />
            {STATUS_TEXT[status]}
          </div>
        )}

        <div className="relative">
          <Stage
            engine={engine}
            clockReady={room.clockReady}
            videoId={videoId}
            reactions={room.reactions}
            onTitle={(t, id) => setTitled({ videoId: id, title: t })}
          />
          {toast && (
            <div
              className="zy-fade-up pointer-events-none absolute left-1/2 top-3 -translate-x-1/2 whitespace-nowrap rounded-full bg-night-950/80 px-3.5 py-1.5 text-xs font-medium text-ivory ring-1 ring-white/10 backdrop-blur"
              role="status"
              data-testid="toast"
            >
              {toast}
            </div>
          )}
        </div>

        {snapshot.needsTap && videoId && (
          <div className="zy-fade-up rounded-2xl bg-wine-900/70 p-3 ring-1 ring-wine-500/30" data-testid="join-banner">
            <button
              type="button"
              onClick={() => engine?.unlock()}
              className="flex w-full items-center justify-center gap-2 rounded-full bg-ivory py-3 text-sm font-semibold text-night-950 transition active:scale-[0.99]"
            >
              <PlayIcon className="h-4 w-4" />
              {partnerName} ile izlemeye katıl
            </button>
            <p className="mt-2 text-center text-xs text-wine-200/90">
              {snapshot.unlockTried
                ? "Hâlâ başlamadıysa videonun üzerindeki ▶ düğmesine dokun."
                : "Tarayıcı otomatik oynatmayı durdurdu; tek dokunuş yeterli."}
            </p>
          </div>
        )}

        {videoId && (
          <div className={`flex items-center gap-2 ${keyboard ? "max-lg:hidden" : ""}`}>
            <p className="min-w-0 flex-1 truncate text-sm text-ivory/85" title={title} data-testid="now-playing">
              {title || "YouTube videosu"}
            </p>
            <button
              type="button"
              onClick={() => setChanging((v) => !v)}
              aria-expanded={changing}
              className="flex shrink-0 items-center gap-1.5 rounded-full border border-white/10 px-3 py-1.5 text-xs text-mist transition hover:border-white/25 hover:text-ivory"
            >
              {changing ? <CloseIcon className="h-3.5 w-3.5" /> : <LinkIcon className="h-3.5 w-3.5" />}
              {changing ? "Vazgeç" : "Video değiştir"}
            </button>
          </div>
        )}

        {changing && videoId && <VideoForm engine={engine} autoFocus onDone={() => setChanging(false)} />}

        <div className={keyboard ? "max-lg:hidden" : ""}>
          <Controls engine={engine} playing={!!shared?.playing} hasVideo={!!videoId} ready={snapshot.ready} />
        </div>

        <div
          className={`zy-scroll-x -mx-1 flex items-center gap-0.5 overflow-x-auto px-1 ${keyboard ? "max-lg:hidden" : ""}`}
          role="toolbar"
          aria-label="Tepkiler"
        >
          {REACTIONS.map((e) => (
            <button
              key={e}
              type="button"
              onClick={() => room.sendReaction(e)}
              aria-label={`${e} tepkisi gönder`}
              className="flex h-11 min-w-10 flex-1 items-center justify-center rounded-full text-[1.4rem] transition hover:bg-white/[0.06] active:scale-90"
              data-testid="reaction-button"
            >
              {e}
            </button>
          ))}
        </div>
      </section>

      {/* Chat column */}
      <aside className="flex min-h-0 flex-1 flex-col border-t border-white/[0.06] lg:col-start-2 lg:row-start-2 lg:border-l lg:border-t-0 lg:bg-night-950/40">
        {room.debug ? (
          <DebugChatSwitch debug={room.debug} keyboard={keyboard}>
            <Chat messages={room.messages} me={member.slot} partner={room.partner} onSend={room.sendMessage} />
          </DebugChatSwitch>
        ) : (
          <Chat messages={room.messages} me={member.slot} partner={room.partner} onSend={room.sendMessage} />
        )}
      </aside>
    </div>
  );
}
