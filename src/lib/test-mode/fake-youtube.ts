"use client";

/**
 * TEST BUILDS ONLY. A stand-in for the YouTube IFrame Player API with the same
 * method names and the quirks the sync engine relies on:
 *  - async state callbacks (BUFFERING -> PLAYING),
 *  - seekTo() on a cued video starts playback,
 *  - optional iOS-style autoplay blocking (?autoplay=blocked): playback only
 *    starts inside a user gesture, after which the element stays unlocked,
 *  - an optional load after a seek on a paused player (__zyFake.setSeekBuffer, 0 by
 *    default): a start before it is done waits for the rest, as a phone does when the
 *    new position is not loaded yet; a fixed time or a random one from a range. Until it
 *    is done getCurrentTime() still answers the old position (the real page hears of the
 *    new one when it has loaded, or with the next state change), and the same seek again
 *    is ignored, as YouTube's player ignores it,
 *  - an optional first load of a cued video (__zyFake.setFirstLoad, off by default) with the
 *    states YouTube's real player was measured to report in a desktop browser (not checked on an
 *    iPhone): a plain playVideo at the beginning
 *    shows BUFFERING until it plays; after a seek, or a cue further on, it shows UNSTARTED
 *    instead (after such a cue the time is 0 for the first 200 ms); a refused one goes back to
 *    UNSTARTED after 300 ms and reports onAutoplayBlocked, or ("stuck") stays BUFFERING and
 *    says nothing: that was never seen, the engine must cope all the same,
 *  - an optional stall of the next resume (__zyFake.setStall, none by default): BUFFERING for
 *    that much longer, once, with no seek before it.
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
  onAutoplayBlocked?: (e: { target: YTPlayer }) => void;
};

declare global {
  interface Window {
    __zyFake?: {
      player: FakePlayer | null;
      userPlay(): void;
      userPause(): void;
      userSeek(t: number): void;
      /** ms a seek on a paused player takes to load: fixed, or random in [min, max]; 0 (default): none */
      setSeekBuffer(ms: number | [number, number]): void;
      /** ms the first load of a cued video takes, with the real player's states; null (default): none, as before */
      setFirstLoad(ms: number | null, refused?: "event" | "stuck"): void;
      /** ms by which the next resume takes longer, once */
      setStall(ms: number): void;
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
  /** the load a seek on a paused player starts (ms) */
  private seekBuffer: number | [number, number] = 0;
  /** performance.now() when the position a paused seek went to is loaded */
  private loadedAt = 0;
  /** what getCurrentTime() still answers while that loads */
  private shown = 0;
  /** the first load of a cued video (ms), null: off */
  private firstLoad: number | null = null;
  private refused: "event" | "stuck" = "event";
  /** this video has not played yet */
  private fresh = false;
  /** the first load under way (its number, 0: none): it ends in PLAYING unless a pause, a seek or another video came */
  private opening = 0;
  private openings = 0;
  /** performance.now() until which a start from a cue further on reports time 0 */
  private zeroUntil = 0;
  /** how much longer the next resume takes (ms) */
  private stall = 0;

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
      this.fresh = true;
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

  /** the real player's first load: `plain`: playVideo without a seek before it */
  private open(plain: boolean) {
    const n = (this.opening = ++this.openings);
    const on = (ms: number, fn: () => void) =>
      this.later(ms, () => {
        if (n === this.opening) fn();
      });
    this.setState(S.UNSTARTED);
    this.setState(S.BUFFERING);
    if (!this.canPlay()) {
      if (this.refused === "stuck") return;
      if (!plain) this.setState(S.UNSTARTED);
      on(300, () => {
        this.opening = 0;
        this.setState(S.UNSTARTED);
        this.events.onAutoplayBlocked?.({ target: this });
      });
      return;
    }
    if (!plain) this.setState(S.UNSTARTED);
    else if (this.base > 0) {
      this.zeroUntil = performance.now() + 200;
      on(200, () => this.setState(S.UNSTARTED));
    }
    on(this.firstLoad ?? 0, () => {
      this.opening = 0;
      this.fresh = false;
      this.setState(S.PLAYING);
    });
  }

  private startPlaying() {
    if (!this.id) return;
    if (this.firstLoad !== null && this.fresh) return this.open(true);
    if (!this.canPlay()) return; // blocked: stays where it is, like iOS
    this.freeze();
    this.st = S.BUFFERING;
    this.fire(S.BUFFERING);
    // a paused seek's load still running: the start waits for the rest of it
    const loading = Math.max(0, this.loadedAt - performance.now());
    const { stall } = this;
    this.stall = 0;
    this.later(120 + loading + stall, () => {
      if (this.st === S.BUFFERING) this.setState(S.PLAYING);
    });
  }

  /** paused, and the position the last seek went to has not loaded yet */
  private loading(): boolean {
    return this.st === S.PAUSED && performance.now() < this.loadedAt;
  }

  private drawSeekBuffer(): number {
    const b = this.seekBuffer;
    return typeof b === "number" ? b : b[0] + Math.random() * (b[1] - b[0]);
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
    this.loadedAt = 0;
    this.fresh = true;
    this.opening = 0;
    this.setState(S.UNSTARTED);
    this.startPlaying();
  }
  cueVideoById(args: { videoId: string; startSeconds?: number }) {
    this.id = args.videoId;
    this.base = args.startSeconds ?? 0;
    this.loadedAt = 0;
    this.fresh = true;
    this.opening = 0;
    this.st = S.CUED;
    this.later(30, () => this.fire(S.CUED));
  }
  playVideo() {
    if (this.st === S.PLAYING || this.st === S.BUFFERING || this.opening) return;
    this.startPlaying();
  }
  pauseVideo() {
    if (this.opening) {
      this.opening = 0;
      if (this.st !== S.UNSTARTED) this.setState(S.UNSTARTED);
      return;
    }
    if (this.st !== S.PLAYING && this.st !== S.BUFFERING) return;
    this.freeze();
    this.setState(S.PAUSED);
  }
  seekTo(seconds: number) {
    const wasPlaying = this.st === S.PLAYING || this.st === S.BUFFERING;
    const to = Math.max(0, Math.min(DURATION, seconds));
    if (this.firstLoad !== null && this.fresh) {
      this.base = to;
      this.zeroUntil = 0;
      return this.open(false);
    }
    if (this.loading() && to === this.base) return;
    const shown = this.getCurrentTime();
    this.base = to;
    if (this.st === S.PLAYING) this.since = performance.now();
    if (this.st === S.CUED || this.st === S.UNSTARTED || this.st === S.ENDED) {
      this.startPlaying();
    } else if (wasPlaying) {
      this.st = S.BUFFERING;
      this.fire(S.BUFFERING);
      this.later(100, () => {
        if (this.st === S.BUFFERING) this.setState(S.PLAYING);
      });
    } else {
      // paused: silent, as before; the new position loads in the background
      this.loadedAt = performance.now() + this.drawSeekBuffer();
      this.shown = shown;
    }
  }
  getCurrentTime() {
    if (this.fresh && performance.now() < this.zeroUntil) return 0;
    return this.loading() ? this.shown : this.time();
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
  setSeekBuffer(ms: number | [number, number]) {
    const ok = (x: number) => Number.isFinite(x) && x >= 0;
    if (typeof ms === "number" ? ok(ms) : ok(ms[0]) && ok(ms[1]) && ms[0] <= ms[1]) this.seekBuffer = ms;
  }
  setFirstLoad(ms: number | null, refused: "event" | "stuck" = "event") {
    if (ms === null || (Number.isFinite(ms) && ms >= 0)) this.firstLoad = ms;
    this.refused = refused;
  }
  setStall(ms: number) {
    if (Number.isFinite(ms) && ms >= 0) this.stall = ms;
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
      setSeekBuffer: (ms) => window.__zyFake?.player?.setSeekBuffer(ms),
      setFirstLoad: (ms, refused) => window.__zyFake?.player?.setFirstLoad(ms, refused),
      setStall: (ms) => window.__zyFake?.player?.setStall(ms),
      snapshot: () =>
        window.__zyFake?.player?.snapshot() ?? { state: -2, time: 0, videoId: null, unlocked: false },
    };
    return p;
  } as unknown as YTNamespace["Player"];
  window.YT = { Player };
}
