"use client";

import { useRef, useState, type FormEvent } from "react";
import { MEMBERS, SLOTS, isSlot, type Slot } from "@/lib/config";
import { safeGet, safeSet } from "@/lib/ids";
import type { Backend, Member } from "@/lib/room/types";
import { FloatingHearts, Wordmark } from "./Brand";

export default function Login({
  backend,
  notice,
  onSignedIn,
}: {
  backend: Backend;
  notice?: string;
  onSignedIn: (m: Member) => void;
}) {
  const [slot, setSlot] = useState<Slot | null>(() => {
    const last = safeGet("zy-last-slot");
    return isSlot(last) ? last : null;
  });
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(notice ?? "");
  const codeRef = useRef<HTMLInputElement>(null);

  function choose(s: Slot) {
    setSlot(s);
    setError("");
    codeRef.current?.focus();
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!slot) {
      setError("Önce kim olduğunu seç.");
      return;
    }
    if (!code.trim()) {
      setError("Erişim kodunu yaz.");
      codeRef.current?.focus();
      return;
    }
    setBusy(true);
    setError("");
    const res = await backend.auth.signIn(slot, code);
    setBusy(false);
    if (!res.ok) {
      setError(res.error);
      setCode("");
      codeRef.current?.focus();
      return;
    }
    safeSet("zy-last-slot", slot);
    onSignedIn(res.member);
  }

  return (
    <main className="zy-backdrop relative flex min-h-dvh flex-col items-center justify-center overflow-hidden px-5 py-10">
      <FloatingHearts />

      <div className="relative w-full max-w-sm zy-fade-up">
        <header className="text-center">
          <Wordmark />
          <p className="mt-3 font-display text-[1.35rem] italic text-ivory/75">Two hearts. One screen.</p>
        </header>

        <form onSubmit={submit} className="relative mt-10 rounded-[1.75rem] border border-white/[0.08] bg-night-900/70 p-5 shadow-[0_30px_80px_-30px_rgb(0_0_0/0.8)] backdrop-blur-md sm:p-6" noValidate>
          {/* lets iOS Keychain save and fill the code for the chosen person */}
          <input
            type="text"
            name="username"
            autoComplete="username"
            value={slot ? MEMBERS[slot].email : ""}
            readOnly
            tabIndex={-1}
            aria-hidden="true"
            className="sr-only"
          />

          <p id="who-label" className="text-sm font-medium text-mist">
            Kimsin?
          </p>
          <div role="radiogroup" aria-labelledby="who-label" className="mt-3 grid grid-cols-2 gap-3">
            {SLOTS.map((s) => {
              const selected = slot === s;
              return (
                <button
                  key={s}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => choose(s)}
                  className={`flex items-center gap-3 rounded-2xl border px-3.5 py-3 text-left transition ${
                    selected
                      ? "border-wine-400/70 bg-wine-800/35 text-ivory shadow-[0_0_0_4px_rgb(190_49_89/0.12)]"
                      : "border-white/10 bg-white/[0.02] text-ivory/80 hover:border-white/20"
                  }`}
                >
                  <span
                    aria-hidden
                    className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full font-display text-lg font-semibold ${
                      selected ? "bg-wine-500 text-ivory" : "bg-night-700 text-mist"
                    }`}
                  >
                    {MEMBERS[s].initial}
                  </span>
                  <span className="text-[0.95rem] font-semibold">{MEMBERS[s].name}</span>
                </button>
              );
            })}
          </div>

          <label htmlFor="zy-code" className="mt-6 block text-sm font-medium text-mist">
            Erişim kodu
          </label>
          <input
            ref={codeRef}
            id="zy-code"
            name="password"
            type="password"
            autoComplete="current-password"
            enterKeyHint="go"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            className="mt-2 block w-full rounded-2xl border border-white/10 bg-night-950/70 px-4 py-3.5 text-center text-lg tracking-[0.3em] text-ivory outline-none transition placeholder:tracking-normal placeholder:text-dusk focus:border-wine-400/70 focus:ring-4 focus:ring-wine-500/15"
            placeholder="••••••"
          />

          <p className="mt-3 min-h-5 text-center text-sm text-wine-200" role="alert" aria-live="polite">
            {error}
          </p>

          <button
            type="submit"
            disabled={busy}
            className="mt-2 flex h-13 w-full items-center justify-center rounded-full bg-wine-600 text-[0.95rem] font-semibold text-ivory shadow-[0_12px_30px_-12px_rgb(190_49_89/0.7)] transition hover:bg-wine-500 active:scale-[0.99] disabled:opacity-60"
          >
            {busy ? "Giriş yapılıyor…" : "Odaya gir"}
          </button>
        </form>

        <p className="mt-6 text-center text-xs text-dusk">Bu oda yalnızca ikimiz için.</p>
      </div>
    </main>
  );
}
