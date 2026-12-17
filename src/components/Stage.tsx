"use client";

import { useEffect, useRef, useState } from "react";
import type { SyncEngine } from "@/lib/sync/engine";
import {
  createYouTubeAdapter,
  describePlayerError,
  loadYouTubeApi,
  type YTPlayer,
  type YouTubeAdapter,
} from "@/lib/youtube-player";
import type { FloatingReaction } from "./useRoom";
import VideoForm from "./VideoForm";

export default function Stage({
  engine,
  clockReady,
  videoId,
  reactions,
  onTitle,
}: {
  engine: SyncEngine | null;
  /** the server clock is synced: before that the player would be timed wrongly */
  clockReady: boolean;
  videoId: string | null;
  reactions: FloatingReaction[];
  onTitle: (title: string, videoId: string | null) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [playerError, setPlayerError] = useState<{ video: string | null; text: string } | null>(null);
  const [apiError, setApiError] = useState<string | null>(null);
  const [apiAttempt, setApiAttempt] = useState(0);
  const titleRef = useRef(onTitle);
  const hasVideo = !!videoId;

  useEffect(() => {
    titleRef.current = onTitle;
  }, [onTitle]);

  // Create the YouTube player once, as soon as the room has a video.
  useEffect(() => {
    const host = hostRef.current;
    if (!engine || !hasVideo || !host || !clockReady) return;
    let cancelled = false;
    let player: YTPlayer | null = null;
    let adapter: YouTubeAdapter | null = null;

    loadYouTubeApi().then(
      (YT) => {
        if (cancelled) return;
        setApiError(null);
        const mount = document.createElement("div");
        host.replaceChildren(mount);
        const first = engine.shared?.videoId ?? undefined;
        player = new YT.Player(mount, {
          width: "100%",
          height: "100%",
          videoId: first,
          playerVars: {
            playsinline: 1,
            rel: 0,
            controls: 1,
            iv_load_policy: 3,
            enablejsapi: 1,
            origin: window.location.origin,
          },
          events: {
            onReady: () => {
              if (cancelled || !adapter) return;
              adapter.markReady();
              engine.attach(adapter);
              const t = adapter.title();
              if (t) titleRef.current(t, adapter.videoId());
            },
            onStateChange: (e) => {
              if (cancelled || !adapter) return;
              engine.onPlayerState(e.data);
              if (e.data === 1 || e.data === 5) {
                setPlayerError(null);
                const t = adapter.title();
                if (t) titleRef.current(t, adapter.videoId());
              }
            },
            onError: (e) => {
              if (!cancelled) setPlayerError({ video: adapter?.videoId() ?? null, text: describePlayerError(e.data) });
            },
          },
        });
        adapter = createYouTubeAdapter(player, first ?? null);
      },
      (err: Error) => {
        if (!cancelled) setApiError(err.message);
      },
    );

    return () => {
      cancelled = true;
      engine.detach();
      try {
        player?.destroy();
      } catch {
        /* already gone */
      }
      host.replaceChildren();
    };
  }, [engine, hasVideo, clockReady, apiAttempt]);

  const errorText = playerError && playerError.video === videoId ? playerError.text : null;

  return (
    <div className="relative aspect-video w-full overflow-hidden rounded-2xl bg-night-950 shadow-[0_24px_60px_-28px_rgb(0_0_0/0.9)] ring-1 ring-white/[0.07]">
      <div ref={hostRef} className="absolute inset-0 [&>iframe]:h-full [&>iframe]:w-full" data-testid="player-host" />

      {!hasVideo && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 bg-[radial-gradient(80%_70%_at_50%_30%,rgb(102_16_43/0.35),transparent)] px-5 text-center">
          <p className="font-display text-2xl italic text-ivory/90 sm:text-3xl">Bu akşam ne izliyoruz?</p>
          <div className="w-full max-w-md">
            <VideoForm engine={engine} autoFocus={false} />
          </div>
        </div>
      )}

      {hasVideo && apiError && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-night-950/90 px-6 text-center" role="alert">
          <p className="text-sm text-wine-200">{apiError}</p>
          <button
            type="button"
            onClick={() => setApiAttempt((n) => n + 1)}
            className="rounded-full border border-white/15 px-4 py-2 text-sm text-ivory"
          >
            Tekrar dene
          </button>
        </div>
      )}

      {errorText && (
        <div className="pointer-events-none absolute inset-x-3 bottom-3 rounded-xl bg-night-950/85 px-3 py-2 text-center text-sm text-wine-200 ring-1 ring-wine-500/30" role="alert">
          {errorText}
        </div>
      )}

      <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden" data-testid="reaction-layer">
        {reactions.map((r) => (
          <span
            key={r.id}
            className="zy-rise text-4xl drop-shadow-[0_4px_12px_rgb(0_0_0/0.5)] sm:text-5xl"
            style={{ left: `${r.x}%`, "--sway": `${r.sway}px` } as React.CSSProperties}
            data-emoji={r.emoji}
          >
            {r.emoji}
          </span>
        ))}
      </div>
    </div>
  );
}
