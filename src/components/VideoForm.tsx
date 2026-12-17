"use client";

import { useState, type FormEvent } from "react";
import type { SyncEngine } from "@/lib/sync/engine";
import { parseYouTube } from "@/lib/youtube-url";
import { LinkIcon } from "./icons";

export default function VideoForm({
  engine,
  autoFocus,
  onDone,
}: {
  engine: SyncEngine | null;
  autoFocus?: boolean;
  onDone?: () => void;
}) {
  const [value, setValue] = useState("");
  const [error, setError] = useState("");

  function submit(e: FormEvent) {
    e.preventDefault();
    const parsed = parseYouTube(value);
    if (!parsed) {
      setError("Bu bir YouTube bağlantısına benzemiyor.");
      return;
    }
    if (!engine) {
      setError("Oda henüz hazır değil, bir saniye.");
      return;
    }
    engine.load(parsed.id, parsed.start);
    setValue("");
    setError("");
    onDone?.();
  }

  return (
    <form onSubmit={submit} className="w-full" noValidate>
      <div className="flex items-center gap-2 rounded-full border border-white/10 bg-night-950/80 p-1.5 pl-4 focus-within:border-wine-400/60">
        <LinkIcon className="h-4 w-4 shrink-0 text-dusk" />
        <label htmlFor="zy-video-url" className="sr-only">
          YouTube bağlantısı
        </label>
        <input
          id="zy-video-url"
          type="url"
          inputMode="url"
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="go"
          autoFocus={autoFocus}
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            if (error) setError("");
          }}
          placeholder="YouTube bağlantısını yapıştır"
          className="min-w-0 flex-1 bg-transparent py-2 text-base text-ivory outline-none placeholder:text-dusk"
        />
        <button
          type="submit"
          className="shrink-0 rounded-full bg-wine-600 px-4 py-2 text-sm font-semibold text-ivory transition hover:bg-wine-500"
        >
          Aç
        </button>
      </div>
      <p className="mt-2 min-h-5 text-center text-sm text-wine-200" role="alert">
        {error}
      </p>
    </form>
  );
}
