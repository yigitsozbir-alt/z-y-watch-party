"use client";

import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  isCallStep,
  stateName,
  type DebugLog,
  type DebugRow,
  type DebugSnapshot,
  type DebugStep,
  type SyncIdentity,
  type SyncMismatch,
} from "@/lib/debug/measure";
import type { EngineDebugInfo, StartDecision, StartKind, SyncV2Info } from "@/lib/sync/engine";

const KIND: Record<DebugRow["kind"], string> = { play: "Oynat", pause: "Durdur", seek: "Konum", video: "Video" };

const ORIGIN: Record<DebugRow["origin"], string> = {
  app: "uygulama düğmesi",
  youtube: "YouTube kontrolü",
  broadcast: "canlı yayın",
  db: "veritabanı",
  peer: "eş cevabı",
};

function ms(v: number | null): string {
  return v === null || !Number.isFinite(v) ? "—" : `${Math.round(v)} ms`;
}

/** +12 ms / −30 ms: for differences, where the sign matters */
function signedMs(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "—";
  const r = Math.round(v);
  return r > 0 ? `+${r} ms` : r < 0 ? `−${-r} ms` : "0 ms";
}

function sec(v: number | null): string {
  return v === null || !Number.isFinite(v) ? "—" : v.toFixed(3);
}

const MODE: Record<"playing" | "paused", string> = { playing: "oynarken", paused: "duraklatılmışken" };

const WHY: Record<"states" | "video" | "event" | "jump", string> = {
  states: "iki oynatıcının durumu farklı",
  video: "farklı video",
  event: "oda durumu henüz iki telefonda aynı değil",
  jump: "bu oynatıcı ölçüm sırasında atladı veya takıldı",
};

/** One player command or state, with where the player and the room's timeline were. */
function Step({ s }: { s: DebugStep }) {
  const call = isCallStep(s.what);
  // seekTo / load: where the player is sent; otherwise where it is
  const at = s.t ?? s.cur;
  const delta = at !== null && s.room !== null ? (at - s.room) * 1000 : null;
  return (
    <li data-step={s.what} data-dt={s.dt} data-t={s.t ?? ""} data-cur={s.cur ?? ""} data-room={s.room ?? ""}>
      <span className="text-dusk">+{Math.round(s.dt)} ms</span>{" "}
      <span className={call ? "text-wine-200" : "font-semibold text-ivory"}>
        {s.what}
        {call ? `(${s.t === null ? "" : sec(s.t)})` : ""}
      </span>
      {s.cur !== null && <> · {call && s.t !== null ? "önce" : "konum"} {sec(s.cur)}</>}
      {s.room !== null && <> · oda {sec(s.room)}</>}
      {delta !== null && <> · Δ {signedMs(delta)}</>}
    </li>
  );
}

function Steps({ steps }: { steps: DebugStep[] }) {
  if (steps.length === 0) return null;
  const names = steps.slice(0, 6).map((s) => s.what);
  return (
    <details className="mt-1.5" data-testid="debug-steps">
      <summary className="cursor-pointer text-[0.65rem] text-dusk">
        Adımlar ({steps.length}): {names.join(" → ")}
        {steps.length > names.length ? " → …" : ""}
      </summary>
      <ol className="mt-1 space-y-0.5 font-mono text-[0.62rem] leading-snug text-mist">
        {steps.map((s, i) => (
          <Step key={i} s={s} />
        ))}
      </ol>
    </details>
  );
}

/** The last drift and the corrections of this phone's engine (both modes). */
function DriftLine({ e }: { e: EngineDebugInfo }) {
  return (
    <p>
      Sapma (lastDrift):{" "}
      <span data-testid="debug-drift">{signedMs(e.lastDrift === null ? null : e.lastDrift * 1000)}</span> · Düzeltme:{" "}
      <span data-testid="debug-corrections">{e.corrections}</span>
      <span className="text-dusk"> · {stateName(e.st)}</span>
    </p>
  );
}

/** The other phone's start, as its last ping answer gave it. */
function syncLabel(s: SyncIdentity | null): string {
  if (!s || s.mode === null) return "—";
  if (s.mode === "v2") return `v2 (sürüm ${s.ver ?? "?"}${s.build ? `, derleme ${s.build}` : ""})`;
  if (s.mode === "p4") return "eski başlatma, P4 açık";
  if (s.mode === "p4off") return "eski başlatma, P4 kapalı (?p4=0)";
  return s.mode;
}

function mismatchText(r: SyncMismatch, mine: SyncIdentity | null, partner: SyncIdentity | null): string {
  switch (r) {
    case "mode":
      return "Karşı telefon v2 modunda değil: iki telefonda da adres ?debug=1&sync=v2 ile açılmalı, yoksa ölçümler karşılaştırılamaz.";
    case "version":
      return `v2 sürümleri farklı (bu: ${mine?.ver ?? "?"}, karşı: ${partner?.ver ?? "?"}): iki telefonda da sayfayı yenile.`;
    case "build":
      return `Derlemeler farklı (bu: ${mine?.build ?? "?"}, karşı: ${partner?.build ?? "?"}): iki telefonda da sayfayı yenile.`;
    case "unknown":
      return "Karşı telefon hangi modda olduğunu bildirmiyor (eski sürüm olabilir): iki telefonda da sayfayı yenile.";
  }
}

const START_KIND: Record<StartKind, string> = { cold: "soğuk başlangıç", resume: "seek'siz devam", resumeSeek: "seek'li devam" };

/** What the last start did: H1 for our own Play, H2's prediction for the room's play. */
function lastStartText(d: StartDecision, threshold: number): string {
  if (d.by === "own") {
    return `bu telefonun Oynat'ı · ${START_KIND[d.kind]} · odanın zamanı ${ms(d.lead * 1000)} ileri başlatıldı · ${
      d.seekTo === null ? "seek yok" : `seekTo(${sec(d.seekTo)})`
    }`;
  }
  if (d.kind === "cold" || d.miss === null) {
    return `karşıdan gelen · ${START_KIND[d.kind]} · seekTo(${sec(d.seekTo)}), ${ms(d.lead * 1000)} sonrasına`;
  }
  const limit = ms(threshold * 1000);
  return d.seekTo === null
    ? `karşıdan gelen · seek'siz başlasa tahmini fark ${signedMs(d.miss * 1000)} ≤ ${limit} → seek yok`
    : `karşıdan gelen · seek'siz başlasa tahmini fark ${signedMs(d.miss * 1000)} > ${limit} → seekTo(${sec(d.seekTo)})`;
}

/** ?sync=v2: the prototype's mode and revision on both phones, what it learned and its last decision. */
function V2Info({ snap, e, v }: { snap: DebugSnapshot; e: EngineDebugInfo; v: SyncV2Info }) {
  const { mine, partner, mismatch } = snap.sync;
  const last = v.last;
  return (
    <div className="space-y-0.5 tabular-nums" data-testid="debug-engine">
      <p>
        Başlatma:{" "}
        <span className="font-semibold text-ivory" data-testid="debug-sync" data-mode="v2" data-ver={v.version}>
          v2 deneme (sürüm {v.version}
          {mine?.build ? `, derleme ${mine.build}` : ""})
        </span>
        {" · karşı: "}
        <span data-testid="debug-partner-sync" data-mode={partner?.mode ?? ""}>
          {syncLabel(partner)}
        </span>
      </p>
      {mismatch.length > 0 && (
        <p className="text-wine-200" data-testid="debug-sync-mismatch" data-reasons={mismatch.join(" ")}>
          {mismatch.map((r) => mismatchText(r, mine, partner)).join(" ")}
        </p>
      )}
      <p
        data-testid="debug-v2-leads"
        data-cold={Math.round(v.leads.cold * 1000)}
        data-resume={Math.round(v.leads.resume * 1000)}
        data-resume-seek={Math.round(v.leads.resumeSeek * 1000)}
        data-samples={`${v.samples.cold},${v.samples.resume},${v.samples.resumeSeek}`}
      >
        Öğrenilen başlama: soğuk {ms(v.leads.cold * 1000)} ({v.samples.cold}) · seek&apos;siz {ms(v.leads.resume * 1000)} (
        {v.samples.resume}) · seek&apos;li {ms(v.leads.resumeSeek * 1000)} ({v.samples.resumeSeek}) · seekLead{" "}
        {ms(e.seekLead * 1000)}
      </p>
      <p
        data-testid="debug-v2-last"
        data-by={last?.by ?? ""}
        data-kind={last?.kind ?? ""}
        data-seek={last?.seekTo ?? ""}
        data-miss={last?.miss === null || !last ? "" : Math.round(last.miss * 1000)}
      >
        Son başlatma: {last ? lastStartText(last, v.threshold) : "—"}
      </p>
      <DriftLine e={e} />
    </div>
  );
}

/** P4, the learned latencies, the last drift and the corrections of this phone's engine. */
function EngineInfo({ snap }: { snap: DebugSnapshot }) {
  const e = snap.engine;
  if (!e) return <p className="text-dusk" data-testid="debug-engine">Oynatıcı hazır değil.</p>;
  if (e.v2) return <V2Info snap={snap} e={e} v={e.v2} />;
  const partner = snap.offset.partnerP4;
  // a v2 phone reports P4 off: say what it really runs instead
  const partnerV2 = snap.sync.partner?.mode === "v2";
  const mismatch = !partnerV2 && partner !== null && partner !== e.startComp;
  return (
    <div className="space-y-0.5 tabular-nums" data-testid="debug-engine">
      <p>
        P4 (başlangıç telafisi):{" "}
        <span className="font-semibold text-ivory" data-testid="debug-p4" data-on={e.startComp ? "1" : "0"}>
          {e.startComp ? "açık" : "kapalı (?p4=0)"}
        </span>
        {" · karşı: "}
        <span data-testid="debug-partner-p4">{partnerV2 ? "v2 (?sync=v2)" : partner === null ? "—" : partner ? "açık" : "kapalı"}</span>
      </p>
      {mismatch && (
        <p className="text-wine-200" data-testid="debug-p4-mismatch">
          P4 iki telefonda farklı: karşılaştırma için ikisinde de aynı olmalı.
        </p>
      )}
      {partnerV2 && (
        <p className="text-wine-200" data-testid="debug-partner-v2">
          Karşı telefon v2 deneme modunda (?sync=v2), bu telefon değil: karşılaştırma için iki telefonda da aynı adres açılmalı.
        </p>
      )}
      <p>
        startLead <span data-testid="debug-start-lead">{ms(e.startLead * 1000)}</span> · seekLead {ms(e.seekLead * 1000)}
        {!e.startComp && <span className="text-dusk"> (P4 kapalı: startLead kullanılmıyor)</span>}
      </p>
      <DriftLine e={e} />
    </div>
  );
}

/** The real distance between the two videos, measured with the pings. */
function OffsetInfo({ snap }: { snap: DebugSnapshot }) {
  const o = snap.offset;
  const s = o.lastSteady;
  return (
    <div className="space-y-0.5 tabular-nums" data-testid="debug-offset">
      {s ? (
        <p
          data-median={o.median ?? ""}
          data-last={s.offset}
          data-samples={o.samples}
          data-mode={s.mode ?? ""}
          data-bound={o.bound ?? ""}
          data-testid="debug-offset-value"
        >
          Konum farkı (karşı − bu): son <span className="font-semibold text-ivory">{signedMs(s.offset)}</span> · ortanca{" "}
          {signedMs(o.median)} <span className="text-dusk">({o.samples} örnek, {s.mode ? MODE[s.mode] : "—"}, hata ≤ ±{ms(o.bound)})</span>
        </p>
      ) : (
        <p className="text-dusk">
          Konum farkı: {o.last ? "ölçülüyor…" : "karşı telefondan konum gelmedi (iki telefonda da ?debug=1 açık olmalı)."}
        </p>
      )}
      {o.last && !o.last.steady && o.last.why && (
        <p className="text-[0.65rem] text-dusk">Son ölçüm sayılmadı: {WHY[o.last.why]}.</p>
      )}
      {o.partnerTabs > 1 && (
        <p className="text-wine-200" data-testid="debug-tabs-warning">
          Karşı tarafta birden fazla sekme cevap veriyor; ölçümler karışabilir. Fazla sekmeleri kapat.
        </p>
      )}
    </div>
  );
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
      data-event={r.eventId}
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
      {r.lead !== undefined && (
        <p className="mt-1 text-[0.65rem] text-dusk" data-testid="debug-row-lead" data-lead={r.lead}>
          v2: {out ? "odanın zamanı" : "gönderen, odanın zamanını"} gönderimden {ms(r.lead)} sonrasına başlattı; ağ süresine
          eklendi.
        </p>
      )}
      <Steps steps={r.steps} />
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
      <EngineInfo snap={snap} />
      <OffsetInfo snap={snap} />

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
      <p className="text-[0.65rem] leading-snug text-dusk">
        Adımlar: oynatıcıya verilen komutlar (seekTo, playVideo, pauseVideo) ve oynatıcının bildirdiği durumlar
        (BUFFERING, PLAYING, PAUSED); süre satırın başından (gönderilen: dokunuş, gelen: alındığı an) · Δ: oynatıcının
        konumu (seekTo&apos;da hedefi) eksi odanın zaman çizgisi · Konum farkı: ping cevabında karşı telefonun okuduğu
        video konumu eksi bu telefonun aynı andaki konumu; saatlere dayanmaz, oynarken hata en çok gidiş-dönüşün yarısı ·
        Sapma: bu oynatıcı eksi odanın zaman çizgisi (sunucu saatiyle)
      </p>
      {snap.engine?.v2 && (
        <p className="text-[0.65rem] leading-snug text-dusk">
          v2 (?sync=v2, deneme): Oynat&apos;a basan telefon seek yapmaz, odanın zamanını kendi öğrendiği başlama süresi kadar
          ileri başlatır. Karşı telefon seek&apos;siz başlasa odadan ne kadar uzak kalacağını tahmin eder; fark{" "}
          {ms(snap.engine.v2.threshold * 1000)}&apos;yi aşarsa seek yapar. Soğuk, seek&apos;siz ve seek&apos;li başlama
          süreleri ayrı ayrı, son 5 ölçümün ortancasıyla öğrenilir. Sapma düzeltmesi ve duraklatılmış hizalama değişmedi.
        </p>
      )}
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
