"use client";

/**
 * TEST BUILDS ONLY. A stand-in for the YouTube IFrame Player API with the same
 * method names and the quirks the sync engine relies on:
 *  - async state callbacks (BUFFERING -> PLAYING),
 *  - seekTo() on a cued video starts playback,
 *  - optional iOS-style autoplay blocking (?autoplay=blocked): playback only
 *    starts inside a user gesture, after which the element stays unlocked.
 * Clicking the fake player toggles playback like tapping YouTube's own controls.
 */

import type { YTNamespace, YTPlayer } from "../media/adapters/youtube";

const S = { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 };
const DURATION = 600;

/**
 * iOS only lets media start inside the call stack of a user gesture (or a
 * postMessage sent from one). Model that strictly: true only while a click /
 * touch event is being dispatched, never for timers.
 */
let inGesture = false;
function trackGestures() {
  const on = () => {
    inGesture = true;
    setTimeout(() => (inGesture = false), 0);
  };
  document.addEventListener("click", on, true);
  document.addEventListener("touchend", on, true);
}

type Events = {
  onReady?: (e: { target: YTPlayer }) => void;
  onStateChange?: (e: { data: number; target: YTPlayer }) => void;
  onError?: (e: { data: number; target: YTPlayer }) => void;
};

declare global {
  interface Window {
    __zyFake?: {
      player: FakePlayer | null;
      userPlay(): void;
      userPause(): void;
      userSeek(t: number): void;
      snapshot(): { state: number; time: number; videoId: string | null; unlocked: boolean };
    };
  }
}

class FakePlayer implements YTPlayer {
  private st = S.UNSTARTED;
  private base = 0;
  private since = 0;
  private id: string | null = null;
  private unlocked: boolean;
  private el: HTMLDivElement;
  private timer: ReturnType<typeof setInterval>;
  private pending: ReturnType<typeof setTimeout>[] = [];

  constructor(
    target: HTMLElement,
    private readonly events: Events,
    videoId: string | undefined,
    start: number,
  ) {
    this.unlocked = new URLSearchParams(location.search).get("autoplay") !== "blocked";
    this.el = document.createElement("div");
    this.el.setAttribute("data-testid", "fake-player");
    this.el.style.cssText =
      "position:absolute;inset:0;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:6px;background:#0b0f1c;color:#cbd3e6;font:13px/1.4 ui-monospace,monospace;cursor:pointer";
    this.el.addEventListener("click", () => {
      if (this.st === S.PLAYING || this.st === S.BUFFERING) this.userPause();
      else this.userPlay();
    });
    target.replaceWith(this.el);
    if (videoId) {
      this.id = videoId;
      this.base = start;
      this.st = S.CUED;
    }
    this.timer = setInterval(() => this.render(), 100);
    this.later(60, () => this.events.onReady?.({ target: this }));
    this.render();
  }

  private later(ms: number, fn: () => void) {
    this.pending.push(setTimeout(fn, ms));
  }

  private fire(state: number) {
    this.events.onStateChange?.({ data: state, target: this });
  }

  private setState(state: number) {
    if (state === S.PLAYING) this.since = performance.now();
    this.st = state;
    this.fire(state);
  }

  private time(): number {
    if (this.st !== S.PLAYING) return this.base;
    return Math.min(DURATION, this.base + (performance.now() - this.since) / 1000);
  }

  private freeze() {
    this.base = this.time();
  }

  private canPlay(): boolean {
    if (this.unlocked) return true;
    if (inGesture) this.unlocked = true;
    return inGesture;
  }

  private startPlaying() {
    if (!this.id) return;
    if (!this.canPlay()) return; // blocked: stays where it is, like iOS
    this.freeze();
    this.st = S.BUFFERING;
    this.fire(S.BUFFERING);
    this.later(120, () => {
      if (this.st === S.BUFFERING) this.setState(S.PLAYING);
    });
  }

  private render() {
    if (this.st === S.PLAYING && this.time() >= DURATION) {
      this.base = DURATION;
      this.setState(S.ENDED);
    }
    const t = this.time();
    this.el.dataset.state = String(this.st);
    this.el.dataset.time = t.toFixed(2);
    this.el.dataset.video = this.id ?? "";
    this.el.dataset.unlocked = String(this.unlocked);
    this.el.textContent = `FAKE PLAYER · ${this.id ?? "—"} · state ${this.st} · ${t.toFixed(1)}s`;
  }

  // ---- YT API
  loadVideoById(args: { videoId: string; startSeconds?: number }) {
    this.id = args.videoId;
    this.base = args.startSeconds ?? 0;
    this.setState(S.UNSTARTED);
    this.startPlaying();
  }
  cueVideoById(args: { videoId: string; startSeconds?: number }) {
    this.id = args.videoId;
    this.base = args.startSeconds ?? 0;
    this.st = S.CUED;
    this.later(30, () => this.fire(S.CUED));
  }
  playVideo() {
    if (this.st === S.PLAYING || this.st === S.BUFFERING) return;
    this.startPlaying();
  }
  pauseVideo() {
    if (this.st !== S.PLAYING && this.st !== S.BUFFERING) return;
    this.freeze();
    this.setState(S.PAUSED);
  }
  seekTo(seconds: number) {
    const wasPlaying = this.st === S.PLAYING || this.st === S.BUFFERING;
    this.base = Math.max(0, Math.min(DURATION, seconds));
    if (this.st === S.PLAYING) this.since = performance.now();
    if (this.st === S.CUED || this.st === S.UNSTARTED || this.st === S.ENDED) {
      this.startPlaying();
    } else if (wasPlaying) {
      this.st = S.BUFFERING;
      this.fire(S.BUFFERING);
      this.later(100, () => {
        if (this.st === S.BUFFERING) this.setState(S.PLAYING);
      });
    }
  }
  getCurrentTime() {
    return this.time();
  }
  getDuration() {
    return this.id ? DURATION : 0;
  }
  getPlayerState() {
    return this.st;
  }
  getVideoData() {
    return { title: this.id ? `Test videosu ${this.id}` : "", video_id: this.id ?? "" };
  }
  destroy() {
    clearInterval(this.timer);
    this.pending.forEach(clearTimeout);
    this.el.remove();
    if (window.__zyFake?.player === this) window.__zyFake.player = null;
  }

  // ---- what a person does on YouTube's own controls
  userPlay() {
    this.unlocked = true;
    if (this.st === S.PLAYING) return;
    this.startPlaying();
  }
  userPause() {
    this.pauseVideo();
  }
  userSeek(t: number) {
    this.seekTo(t);
  }
  snapshot() {
    return { state: this.st, time: this.time(), videoId: this.id, unlocked: this.unlocked };
  }
}

export function installFakeYouTube(): void {
  if (window.YT?.Player) return;
  trackGestures();
  const Player = function (
    this: unknown,
    el: HTMLElement | string,
    opts: { videoId?: string; playerVars?: Record<string, string | number>; events?: Events },
  ) {
    const target = typeof el === "string" ? document.getElementById(el)! : el;
    const p = new FakePlayer(target, opts.events ?? {}, opts.videoId, Number(opts.playerVars?.start ?? 0));
    window.__zyFake = {
      player: p,
      userPlay: () => window.__zyFake?.player?.userPlay(),
      userPause: () => window.__zyFake?.player?.userPause(),
      userSeek: (t) => window.__zyFake?.player?.userSeek(t),
      snapshot: () =>
        window.__zyFake?.player?.snapshot() ?? { state: -2, time: 0, videoId: null, unlocked: false },
    };
    return p;
  } as unknown as YTNamespace["Player"];
  window.YT = { Player };
}
