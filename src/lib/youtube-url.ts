const ID_RE = /^[A-Za-z0-9_-]{11}$/;

export function isVideoId(v: unknown): v is string {
  return typeof v === "string" && ID_RE.test(v);
}

/** "90", "90s", "1m30s", "1h2m3s" -> seconds. Anything else -> 0. */
export function parseTimeParam(v: string | null | undefined): number {
  if (!v) return 0;
  const s = v.trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.floor(parseFloat(s));
  const m = s.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
  if (!m || (!m[1] && !m[2] && !m[3])) return 0;
  return Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
}

export type ParsedVideo = { id: string; start: number };

/**
 * Accepts every common YouTube link shape (watch, youtu.be, shorts, embed,
 * live, music, mobile, nocookie) or a bare 11-character id.
 */
export function parseYouTube(input: string): ParsedVideo | null {
  const raw = (input || "").trim();
  if (!raw) return null;
  if (ID_RE.test(raw)) return { id: raw, start: 0 };

  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;

  const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, "");
  let id: string | null = null;

  if (host === "youtu.be") {
    id = url.pathname.split("/")[1] || null;
  } else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    if (url.pathname === "/watch") {
      id = url.searchParams.get("v");
    } else {
      const m = url.pathname.match(/^\/(?:shorts|embed|live|v|e)\/([^/?#]+)/);
      if (m) id = m[1];
    }
  }

  if (!id || !ID_RE.test(id)) return null;

  const hashT = url.hash.match(/[#&]t=([^&]+)/)?.[1] ?? null;
  const start = parseTimeParam(url.searchParams.get("t") ?? url.searchParams.get("start") ?? hashT);
  return { id, start };
}

export function formatTime(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) totalSeconds = 0;
  const s = Math.floor(totalSeconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  return `${h > 0 ? `${h}:` : ""}${mm}:${String(sec).padStart(2, "0")}`;
}
