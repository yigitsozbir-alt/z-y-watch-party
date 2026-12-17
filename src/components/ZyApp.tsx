"use client";

import { useEffect, useState } from "react";
import { getBackend } from "@/lib/backend";
import { IS_CONFIGURED } from "@/lib/config";
import type { Backend, Member } from "@/lib/room/types";
import { FloatingHearts, Wordmark } from "./Brand";
import Login from "./Login";
import Room from "./Room";

type Phase =
  | { kind: "boot" }
  | { kind: "unconfigured" }
  | { kind: "error"; message: string }
  | { kind: "login"; notice?: string }
  | { kind: "room"; member: Member };

export default function ZyApp() {
  const [phase, setPhase] = useState<Phase>(() => (IS_CONFIGURED ? { kind: "boot" } : { kind: "unconfigured" }));
  const [backend, setBackend] = useState<Backend | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!IS_CONFIGURED) return;
    let cancelled = false;
    let unsubscribe = () => {};
    (async () => {
      try {
        const b = await getBackend();
        if (cancelled) return;
        setBackend(b);
        unsubscribe = b.auth.onSignedOut(() => setPhase({ kind: "login" }));
        const m = await b.auth.currentMember();
        if (cancelled) return;
        if (m === "not-member") {
          await b.auth.signOut();
          setPhase({ kind: "login", notice: "Bu hesap Z&Y odasına kayıtlı değil." });
        } else if (m) {
          setPhase({ kind: "room", member: m });
        } else {
          setPhase({ kind: "login" });
        }
      } catch {
        if (!cancelled) setPhase({ kind: "error", message: "Sunucuya ulaşılamadı. İnternet bağlantını kontrol et." });
      }
    })();
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [attempt]);

  if (phase.kind === "room" && backend) {
    return (
      <Room
        key={phase.member.userId}
        backend={backend}
        member={phase.member}
        onSignOut={async () => {
          await backend.auth.signOut().catch(() => undefined);
          setPhase({ kind: "login" });
        }}
      />
    );
  }

  if (phase.kind === "login" && backend) {
    return <Login backend={backend} notice={phase.notice} onSignedIn={(member) => setPhase({ kind: "room", member })} />;
  }

  return (
    <main className="zy-backdrop relative flex min-h-dvh flex-col items-center justify-center overflow-hidden px-6 text-center">
      <FloatingHearts />
      <div className="relative zy-fade-up">
        <Wordmark />
        <p className="mt-4 font-display text-xl italic text-ivory/70">Two hearts. One screen.</p>
        {phase.kind === "boot" && (
          <p className="mt-10 text-sm text-mist" role="status">
            Hazırlanıyor…
          </p>
        )}
        {phase.kind === "error" && (
          <div className="mt-10 space-y-4" role="alert">
            <p className="text-sm text-wine-200">{phase.message}</p>
            <button
              type="button"
              onClick={() => {
                setPhase({ kind: "boot" });
                setAttempt((n) => n + 1);
              }}
              className="rounded-full border border-white/15 px-5 py-2.5 text-sm text-ivory transition hover:border-white/30"
            >
              Tekrar dene
            </button>
          </div>
        )}
        {phase.kind === "unconfigured" && (
          <div className="mx-auto mt-10 max-w-sm rounded-2xl border border-white/10 bg-white/[0.03] p-5 text-left text-sm text-mist" role="alert">
            <p className="font-semibold text-ivory">Yapılandırma eksik</p>
            <p className="mt-2">
              Supabase bağlantı bilgileri bu derlemede yok. Vercel ortam değişkenlerine{" "}
              <code className="text-wine-300">NEXT_PUBLIC_SUPABASE_URL</code> ve{" "}
              <code className="break-all text-wine-300">NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY</code> ekleyip yeniden dağıtın.
            </p>
          </div>
        )}
      </div>
    </main>
  );
}
