"use client";

import { useEffect, useRef, useState } from "react";
import type { SyncEngine } from "@/lib/sync/engine";
import { formatTime } from "@/lib/youtube-url";
import { BackIcon, ForwardIcon, PauseIcon, PlayIcon } from "./icons";

export default function Controls({
  engine,
  playing,
  hasVideo,
  ready,
}: {
  engine: SyncEngine | null;
  playing: boolean;
  hasVideo: boolean;
  /** the YouTube player is attached; until then a tap would be lost */
  ready: boolean;
}) {
  const [time, setTime] = useState({ t: 0, d: 0 });
  const [drag, setDrag] = useState<number | null>(null);
  const rangeRef = useRef<HTMLInputElement>(null);
  const dragRef = useRef<number | null>(null);

  useEffect(() => {
    if (!engine) return;
    const id = setInterval(() => setTime(engine.mediaTime()), 250);
    return () => clearInterval(id);
  }, [engine]);

  // Commit a seek on release (native "change"), not on every pixel of the drag.
  useEffect(() => {
    const el = rangeRef.current;
    if (!el || !engine) return;
    const commit = () => {
      const v = dragRef.current ?? Number(el.value);
      dragRef.current = null;
      setDrag(null);
      if (Number.isFinite(v)) engine.seekTo(v);
    };
    el.addEventListener("change", commit);
    return () => el.removeEventListener("change", commit);
  }, [engine]);

  const disabled = !engine || !hasVideo || !ready;
  const d = time.d;
  const shown = drag ?? time.t;
  const pct = d > 0 ? Math.min(100, (shown / d) * 100) : 0;

  return (
    <div className="w-full" data-testid="controls">
      <div className="flex items-center gap-3">
        <span className="w-12 shrink-0 text-right text-xs tabular-nums text-mist" data-testid="time-current">
          {formatTime(shown)}
        </span>
        <input
          ref={rangeRef}
          type="range"
          aria-label="Videoda konum"
          className="zy-range flex-1"
          min={0}
          max={d > 0 ? Math.floor(d) : 0}
          step={1}
          value={d > 0 ? Math.min(Math.floor(shown), Math.floor(d)) : 0}
          disabled={disabled || d <= 0}
          style={{ "--pct": `${pct}%` } as React.CSSProperties}
          onChange={(e) => {
            const v = Number(e.target.value);
            dragRef.current = v;
            setDrag(v);
          }}
        />
        <span className="w-12 shrink-0 text-xs tabular-nums text-mist">{formatTime(d)}</span>
      </div>

      <div className="mt-1 flex items-center justify-center gap-6">
        <button
          type="button"
          aria-label="10 saniye geri"
          disabled={disabled}
          onClick={() => engine?.seekBy(-10)}
          className="flex h-11 w-11 items-center justify-center rounded-full text-ivory/80 transition hover:bg-white/5 hover:text-ivory disabled:opacity-30"
        >
          <BackIcon className="h-6 w-6" />
        </button>
        <button
          type="button"
          aria-label={playing ? "Duraklat" : "Oynat"}
          disabled={disabled}
          onClick={() => engine?.toggle()}
          data-testid="toggle-play"
          data-playing={playing}
          className="flex h-14 w-14 items-center justify-center rounded-full bg-ivory text-night-950 shadow-[0_10px_30px_-10px_rgb(246_195_209/0.55)] transition hover:scale-[1.03] active:scale-95 disabled:opacity-30"
        >
          {playing ? <PauseIcon className="h-6 w-6" /> : <PlayIcon className="ml-0.5 h-6 w-6" />}
        </button>
        <button
          type="button"
          aria-label="10 saniye ileri"
          disabled={disabled}
          onClick={() => engine?.seekBy(10)}
          className="flex h-11 w-11 items-center justify-center rounded-full text-ivory/80 transition hover:bg-white/5 hover:text-ivory disabled:opacity-30"
        >
          <ForwardIcon className="h-6 w-6" />
        </button>
      </div>
    </div>
  );
}
