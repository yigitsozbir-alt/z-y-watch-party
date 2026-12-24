"use client";

/**
 * YouTube, as a MediaPlayerAdapter (multi-provider plan, phase 1). The calls to the
 * IFrame Player API are the ones the app made before the move, unchanged.
 */

import {
  sourceKey,
  type MediaPlayerAdapter,
  type MediaPlayerEvents,
  type MediaPlayerFactory,
  type MediaSource,
  type PlayerCapabilities,
} from "../types";

/** The subset of the YouTube IFrame Player API we use. */
export interface YTPlayer {
  loadVideoById(args: { videoId: string; startSeconds?: number }): void;
  cueVideoById(args: { videoId: string; startSeconds?: number }): void;
  playVideo(): void;
  pauseVideo(): void;
  seekTo(seconds: number, allowSeekAhead: boolean): void;
  getCurrentTime(): number;
  getDuration(): number;
  /** how much of the video is loaded (0..1), as its frame last reported it */
  getVideoLoadedFraction?(): number;
  getPlayerState(): number;
  getVideoData?(): { title?: string; video_id?: string } | undefined;
  destroy(): void;
}

export interface YTNamespace {
  Player: new (
    el: HTMLElement | string,
    opts: {
      width?: string | number;
      height?: string | number;
      videoId?: string;
      host?: string;
      playerVars?: Record<string, string | number>;
      events?: {
        onReady?: (e: { target: YTPlayer }) => void;
        onStateChange?: (e: { data: number; target: YTPlayer }) => void;
        onError?: (e: { data: number; target: YTPlayer }) => void;
        /** the browser blocked autoplay or scripted playback (in the IFrame API since November 2023) */
        onAutoplayBlocked?: (e: { target: YTPlayer }) => void;
      };
    },
  ) => YTPlayer;
}

declare global {
  interface Window {
    YT?: YTNamespace;
    onYouTubeIframeAPIReady?: () => void;
  }
}

let apiPromise: Promise<YTNamespace> | null = null;

/** Loads https://www.youtube.com/iframe_api once (or the fake player in test builds). */
export function loadYouTubeApi(): Promise<YTNamespace> {
  if (typeof window === "undefined") return Promise.reject(new Error("no window"));
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (apiPromise) return apiPromise;

  apiPromise = new Promise<YTNamespace>((resolve, reject) => {
    if (process.env.NEXT_PUBLIC_ZY_TEST_MODE === "1") {
      import("../../test-mode/fake-youtube").then(
        (m) => {
          m.installFakeYouTube();
          resolve(window.YT!);
        },
        (e) => reject(e),
      );
      return;
    }
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      prev?.();
      if (window.YT?.Player) resolve(window.YT);
    };
    const tag = document.createElement("script");
    tag.src = "https://www.youtube.com/iframe_api";
    tag.async = true;
    tag.onerror = () => {
      apiPromise = null;
      tag.remove();
      reject(new Error("YouTube oynatıcısı yüklenemedi."));
    };
    document.head.appendChild(tag);
    window.setTimeout(() => {
      if (!window.YT?.Player) {
        apiPromise = null;
        reject(new Error("YouTube oynatıcısı zaman aşımına uğradı."));
      }
    }, 20000);
  });
  return apiPromise;
}

/** Full control, time and state events; the rate only comes in coarse steps, so no soft correction. */
export const YOUTUBE_CAPS: PlayerCapabilities = Object.freeze({ control: true, time: true, events: true, rate: false });

export interface YouTubeAdapter extends MediaPlayerAdapter {
  readonly kind: "youtube";
  markReady(): void;
}

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

export function createYouTubeAdapter(player: YTPlayer, initialId: string | null): YouTubeAdapter {
  let isReady = false;
  let id = initialId;
  const load = (source: MediaSource, start: number, autoplay: boolean) => {
    id = source.id;
    const args = { videoId: source.id, startSeconds: Math.max(0, start) };
    safe(() => (autoplay ? player.loadVideoById(args) : player.cueVideoById(args)), undefined);
  };
  return {
    kind: "youtube",
    caps: YOUTUBE_CAPS,
    markReady() {
      isReady = true;
    },
    ready() {
      return isReady;
    },
    load,
    loadVideo(videoId, start, autoplay) {
      load({ kind: "youtube", id: videoId }, start, autoplay);
    },
    play() {
      safe(() => player.playVideo(), undefined);
    },
    pause() {
      safe(() => player.pauseVideo(), undefined);
    },
    seek(t) {
      safe(() => player.seekTo(Math.max(0, t), true), undefined);
    },
    currentTime() {
      const v = safe(() => player.getCurrentTime(), 0);
      return Number.isFinite(v) ? v : 0;
    },
    timeKnown() {
      return Number.isFinite(safe(() => player.getCurrentTime(), Number.NaN));
    },
    loadedFraction() {
      const v = safe(() => player.getVideoLoadedFraction?.(), undefined);
      return typeof v === "number" && Number.isFinite(v) ? v : null;
    },
    duration() {
      const v = safe(() => player.getDuration(), 0);
      return Number.isFinite(v) ? v : 0;
    },
    state() {
      const v = safe(() => player.getPlayerState(), -1);
      return typeof v === "number" ? v : -1;
    },
    videoId() {
      return id;
    },
    sourceKey() {
      return id === null ? null : sourceKey({ kind: "youtube", id });
    },
    title() {
      return safe(() => player.getVideoData?.()?.title ?? "", "");
    },
    destroy() {
      isReady = false;
      safe(() => player.destroy(), undefined);
    },
  };
}

/** Makes YouTube players with the loaded IFrame API (the options are the app's, unchanged). */
export function youtubeFactory(YT: YTNamespace): MediaPlayerFactory {
  return {
    kind: "youtube",
    caps: YOUTUBE_CAPS,
    create(host: HTMLElement, source: MediaSource | null, events: MediaPlayerEvents): YouTubeAdapter {
      const mount = host.ownerDocument.createElement("div");
      host.replaceChildren(mount);
      const first = source?.id;
      // Nothing is reported before the adapter exists (the API calls back only once its iframe loaded).
      let adapter: YouTubeAdapter | null = null;
      const player = new YT.Player(mount, {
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
            if (!adapter) return;
            adapter.markReady();
            events.onReady();
          },
          onStateChange: (e) => {
            if (adapter) events.onStateChange(e.data);
          },
          onError: (e) => events.onError(describePlayerError(e.data)),
          // the default mode does not ask for it, so its options stay exactly as they were
          ...(events.onAutoplayBlocked ? { onAutoplayBlocked: () => events.onAutoplayBlocked?.() } : {}),
        },
      });
      adapter = createYouTubeAdapter(player, first ?? null);
      return adapter;
    },
  };
}

/** Loads the IFrame API once (the fake player in test builds) and returns the factory. */
export function loadYouTubeFactory(): Promise<MediaPlayerFactory> {
  return loadYouTubeApi().then(youtubeFactory);
}

export function describePlayerError(code: number): string {
  switch (code) {
    case 2:
      return "Video bağlantısı geçersiz görünüyor.";
    case 5:
      return "Bu video tarayıcıda oynatılamadı.";
    case 100:
      return "Video bulunamadı ya da gizli.";
    case 101:
    case 150:
      return "Video sahibi başka sitelerde oynatılmasına izin vermiyor. Başka bir video deneyin.";
    case 153:
      return "YouTube oynatıcı yapılandırma hatası (yönlendiren bilgisi eksik).";
    default:
      return `YouTube oynatıcı hatası (${code}).`;
  }
}
