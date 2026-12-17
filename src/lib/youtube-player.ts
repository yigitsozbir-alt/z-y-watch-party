"use client";

import type { PlayerAdapter } from "./sync/engine";

/** The subset of the YouTube IFrame Player API we use. */
export interface YTPlayer {
  loadVideoById(args: { videoId: string; startSeconds?: number }): void;
  cueVideoById(args: { videoId: string; startSeconds?: number }): void;
  playVideo(): void;
  pauseVideo(): void;
  seekTo(seconds: number, allowSeekAhead: boolean): void;
  getCurrentTime(): number;
  getDuration(): number;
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
      import("./test-mode/fake-youtube").then(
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

export interface YouTubeAdapter extends PlayerAdapter {
  markReady(): void;
  title(): string;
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
  return {
    markReady() {
      isReady = true;
    },
    ready() {
      return isReady;
    },
    loadVideo(videoId, start, autoplay) {
      id = videoId;
      const args = { videoId, startSeconds: Math.max(0, start) };
      safe(() => (autoplay ? player.loadVideoById(args) : player.cueVideoById(args)), undefined);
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
    title() {
      return safe(() => player.getVideoData?.()?.title ?? "", "");
    },
  };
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
