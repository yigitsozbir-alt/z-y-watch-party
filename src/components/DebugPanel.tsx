"use client";

import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import type { DebugLog, DebugRow } from "@/lib/debug/measure";

const KIND: Record<DebugRow["kind"], string> = { play: "Oynat", pause: "Durdur", seek: "Konum", video: "Video" };

const ORIGIN: Record<DebugRow["origin"], string> = {
  app: "uygulama düğmesi",
  youtube: "YouTube kontrolü",
  broadcast: "canlı yayın",
  db: "veritabanı",
  peer: "eş cevabı",
};

function ms(v: number | null): string {
  return v === null ? "—" : `${Math.round(v)} ms`;
}

function clockText(wall: number): string {
  return new Date(wall).toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function Segment({ name, label, value, strong }: { name: string; label: string; value: number | null; strong?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <dt className="text-dusk">{label}</dt>
      <dd className={`tabular-nums ${strong ? "font-semibold text-ivory" : "text-mist"}`} data-seg={name}>
        {ms(value)}
      </dd>
    </div>
  );
}

function Row({ r }: { r: DebugRow }) {
  const out = r.dir === "out";
  return (
    <li
      className="rounded-xl bg-white/[0.03] px-2.5 py-2 ring-1 ring-white/[0.05]"
      data-testid="debug-row"
      data-kind={r.kind}
      data-dir={r.dir}
      data-origin={r.origin}
    >
      <p className="mb-1 flex items-baseline justify-between gap-2">
        <span className="font-semibold text-ivory">
          {out ? "↑ Gönderilen" : "↓ Gelen"} · {KIND[r.kind]}
        </span>
        <span className="text-[0.65rem] text-dusk">
          {ORIGIN[r.origin]} · {clockText(r.wall)}
        </span>
      </p>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-0.5">
        {out && <Segment name="inputToSend" label="giriş→gönderim" value={r.inputToSend} />}
        {out && <Segment name="ownPlayer" label="kendi oynatıcı" value={r.ownPlayer} />}
        <Segment name="net" label="ağ" value={r.net} />
        <Segment name="engine" label="motor" value={r.engine} />
        <Segment name="player" label="oynatıcı" value={r.player} />
        {out && <Segment name="total" label="toplam" value={r.total} strong />}
      </dl>
      {r.origin === "db" && <p className="mt-1 text-[0.65rem] text-dusk">Veritabanı kopyası: ağ süresi ölçülmez.</p>}
    </li>
  );
}

/** ?debug=1 only: where each play / pause / seek spent its time. */
export default function DebugPanel({ debug }: { debug: DebugLog }) {
  const snap = useSyncExternalStore(debug.subscribe, debug.getSnapshot, debug.getSnapshot);
  const [copy, setCopy] = useState<{ state: "ok" | "fail"; text?: string } | null>(null);

  useEffect(() => {
    if (copy?.state !== "ok") return;
    const t = setTimeout(() => setCopy(null), 2000);
    return () => clearTimeout(t);
  }, [copy]);

  const copyJson = async () => {
    const text = JSON.stringify(debug.toJSON(), null, 2);
    try {
      if (!navigator.clipboard) throw new Error("no clipboard");
      await navigator.clipboard.writeText(text);
      setCopy({ state: "ok" });
    } catch {
      // Insecure page or permission refused: show the text to select by hand.
      setCopy({ state: "fail", text });
    }
  };

  const { rtt } = snap;

  return (
    <section aria-label="Gecikme ölçümü" className="space-y-2 text-xs text-mist" data-testid="debug-panel">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="mr-auto font-semibold text-ivory">
          Gecikme ölçümü <span className="font-normal text-dusk">(?debug=1)</span>
        </h2>
        <button
          type="button"
          onClick={() => void copyJson()}
          className="rounded-full border border-white/10 px-3 py-1.5 text-xs text-ivory transition hover:border-white/25"
        >
          Kopyala (JSON)
        </button>
        <button
          type="button"
          onClick={() => {
            debug.clear();
            setCopy(null);
          }}
          className="rounded-full border border-white/10 px-3 py-1.5 text-xs text-mist transition hover:border-white/25 hover:text-ivory"
        >
          Temizle
        </button>
      </div>
      <p role="status" className="min-h-4 text-[0.7rem]" data-testid="debug-copy-status">
        {copy?.state === "ok" ? "Kopyalandı" : copy?.state === "fail" ? "Kopyalanamadı; metni aşağıdan seç." : ""}
      </p>
      {copy?.state === "fail" && copy.text && (
        <textarea
          readOnly
          value={copy.text}
          aria-label="Ölçüm kayıtları (JSON)"
          className="h-32 w-full rounded-lg bg-night-950 p-2 font-mono text-[0.65rem] text-mist ring-1 ring-white/10"
          onFocus={(e) => e.currentTarget.select()}
        />
      )}

      <p className="tabular-nums" data-testid="debug-rtt">
        Gidiş-dönüş: son {ms(rtt.last)} · ortanca {ms(rtt.median)} · tek yön ≈{" "}
        {ms(rtt.median === null ? null : rtt.median / 2)} <span className="text-dusk">({rtt.samples} örnek)</span>
      </p>
      <p className={snap.partnerDebug ? "text-wine-200" : "text-dusk"} data-testid="debug-partner">
        {snap.partnerDebug
          ? "Karşı telefon ölçüme katılıyor."
          : "Karşı telefonda da ?debug=1 açık olmalı; açık değilse yalnızca bu telefonun payı görünür."}
      </p>

      {snap.rows.length === 0 ? (
        <p className="py-2 text-dusk">Henüz kayıt yok. Oynat, durdur veya konum değiştir.</p>
      ) : (
        <ul className="space-y-1.5" aria-label="Ölçüm kayıtları">
          {snap.rows.map((r) => (
            <Row key={`${r.dir}-${r.eventId}`} r={r} />
          ))}
        </ul>
      )}

      <p className="text-[0.65rem] leading-snug text-dusk">
        giriş→gönderim: dokunuştan yayına · ağ: yayından karşı telefona (sunucu saatiyle; saat hatasını içerir, tek yönle
        karşılaştır) · motor: alındıktan oynatıcı komutuna · oynatıcı: komuttan görüntüye · toplam: dokunuştan karşı
        telefonun görüntüsüne
      </p>
    </section>
  );
}

/**
 * ?debug=1 only: the chat column switches between the chat and the measurements,
 * so the panel scrolls in the chat's space and never pushes the player off a phone screen.
 * The chat stays mounted (its draft and scroll survive switching).
 */
export function DebugChatSwitch({ debug, keyboard, children }: { debug: DebugLog; keyboard: boolean; children: ReactNode }) {
  const [view, setView] = useState<"debug" | "chat">("debug");
  const tab = (v: "debug" | "chat", label: string) => (
    <button
      type="button"
      aria-pressed={view === v}
      onClick={() => setView(v)}
      className={`rounded-full px-3 py-1 text-xs transition ${
        view === v ? "bg-white/10 font-semibold text-ivory" : "text-mist hover:text-ivory"
      }`}
    >
      {label}
    </button>
  );
  return (
    <>
      <div className={`flex gap-1 px-3 pt-2 ${keyboard ? "max-lg:hidden" : ""}`} role="group" aria-label="Görünüm">
        {tab("chat", "Sohbet")}
        {tab("debug", "Ölçüm")}
      </div>
      <div className={`${view === "chat" ? "flex" : "hidden"} min-h-0 flex-1 flex-col`}>{children}</div>
      {view === "debug" && (
        <div
          className="zy-scroll-y min-h-0 flex-1 overflow-y-auto px-3 pb-3 pt-2"
          role="region"
          tabIndex={0}
          aria-label="Ölçüm paneli"
        >
          <DebugPanel debug={debug} />
        </div>
      )}
    </>
  );
}
