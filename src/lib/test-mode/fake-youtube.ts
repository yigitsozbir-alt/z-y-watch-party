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
 *    that much longer, once, with no seek before it,
 *  - getVideoLoadedFraction(): 0 until the video has played, and again at its end; else the share
 *    up to 20 s ahead,
 *  - an optional quick second start (__zyFake.setAgain, off by default), as YouTube's player was
 *    measured to make with an iPhone's user agent (on a computer, not checked on an iPhone): a
 *    first load cut short (a pause, a refusal, the page hidden under it) is all there at the next
 *    start, which takes only that long; further on in the video the loaded share says so, at its
 *    beginning it stays 0. A video never started takes its whole first load, also after the page
 *    was hidden. Hiding the page ends a load under way (UNSTARTED), and pauses what plays,
 *  - an optional start from the end of the video as YouTube's player was measured to make it
 *    (__zyFake.setReplay, off by default; on a computer, not checked on an iPhone): it says PLAYING
 *    30 ms after the call, BUFFERING right after that, and PLAYING again only as it really plays,
 *  - an optional moment after a cue in which it still answers for the video before, where that one
 *    has ended (__zyFake.setStale, off by default), as YouTube's player was measured to do for 160 to
 *    320 ms (on a computer, not checked on an iPhone): a play given then starts the old video again,
 *    PLAYING and BUFFERING told, and is lost as the new one says CUED.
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
      /** ms a start takes after a first load that was cut short; null (default): as long as the first, as before */
      setAgain(ms: number | null): void;
      /** ms after which a start from the end of the video really plays; null (default): as any other start, as before */
      setReplay(ms: number | null): void;
      /** ms for which it still answers for a video that has ended once another one is cued; null (default): none, as before */
      setStale(ms: number | null): void;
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
  /** the first load, or the start from the end, under way (its number, 0: none): it ends in PLAYING unless a pause, a seek or another video came */
  private opening = 0;
  private openings = 0;
  /** performance.now() until which a start from a cue further on reports time 0 */
  private zeroUntil = 0;
  /** how much longer the next resume takes (ms) */
  private stall = 0;
  /** what a start takes after a first load that was cut short (ms), null: off */
  private again: number | null = null;
  /** when a start from the end really plays (ms after the call), null: off */
  private replay: number | null = null;
  /** how long after a cue it still answers for a video that has ended (ms), null: off */
  private stale: number | null = null;
  /** that video's state while it does, and whether it was told to start again */
  private gone: { st: number; again: boolean } | null = null;
  /** the first load of this video has begun, whatever became of it */
  private began = false;
  /** some of this video is loaded, and the player says so */
  private loaded = false;
  private readonly onPage = () => {
    if (this.again === null || document.visibilityState !== "hidden") return;
    if (this.opening) this.later(10, () => this.pauseVideo());
    else this.pauseVideo();
  };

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
    document.addEventListener("visibilitychange", this.onPage);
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
    if (state === S.PLAYING) {
      this.since = performance.now();
      this.loaded = true;
    }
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

  /** a start with steps of its own begins: they are dropped once `opening` is another one, or none */
  private steps() {
    const n = (this.opening = ++this.openings);
    return (ms: number, fn: () => void) =>
      this.later(ms, () => {
        if (n === this.opening) fn();
      });
  }

  /** the real player's start from the end: it says PLAYING before it has loaded the beginning */
  private fromEnd(ms: number) {
    const on = this.steps();
    if (this.base >= DURATION) this.base = 0;
    const from = this.base;
    on(30, () => this.setState(S.PLAYING));
    on(45, () => {
      this.base = from;
      this.setState(S.BUFFERING);
    });
    on(Math.max(ms, 50), () => {
      this.opening = 0;
      this.setState(S.PLAYING);
    });
  }

  /** the real player's first load: `plain`: playVideo without a seek before it */
  private open(plain: boolean) {
    const on = this.steps();
    if (this.again !== null && this.began && this.canPlay()) {
      on(this.again, () => {
        this.opening = 0;
        this.fresh = false;
        this.setState(S.BUFFERING);
        this.setState(S.PLAYING);
      });
      return;
    }
    this.began = true;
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

  /** a play or a seek that a video which has ended still takes: it starts again, until the cue ends that */
  private lost(): boolean {
    const { gone } = this;
    if (!gone) return false;
    if (!gone.again)
      this.later(30, () => {
        for (const st of [S.PLAYING, S.BUFFERING]) if (this.gone === gone) this.fire((gone.st = st));
      });
    return (gone.again = true);
  }

  private startPlaying() {
    if (!this.id) return;
    if (this.firstLoad !== null && this.fresh) return this.open(true);
    if (!this.canPlay()) return; // blocked: stays where it is, like iOS
    if (this.replay !== null && this.st === S.ENDED) return this.fromEnd(this.replay);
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
    this.began = this.loaded = false;
    this.opening = 0;
    this.setState(S.UNSTARTED);
    this.startPlaying();
  }
  cueVideoById(args: { videoId: string; startSeconds?: number }) {
    const gone = (this.gone = this.stale !== null && this.st === S.ENDED ? { st: S.ENDED, again: false } : null);
    this.id = args.videoId;
    this.base = args.startSeconds ?? 0;
    this.loadedAt = 0;
    this.fresh = true;
    this.began = this.loaded = false;
    this.opening = 0;
    this.st = S.CUED;
    this.later(gone ? this.stale! : 30, () => {
      this.gone = null;
      this.fire(S.CUED);
    });
  }
  playVideo() {
    if (this.lost()) return;
    if (this.st === S.PLAYING || this.st === S.BUFFERING || this.opening) return;
    this.startPlaying();
  }
  pauseVideo() {
    if (this.opening && this.fresh) {
      this.opening = 0;
      if (this.again !== null && this.base > 0) this.loaded = true;
      if (this.st !== S.UNSTARTED) this.setState(S.UNSTARTED);
      return;
    }
    this.opening = 0;
    if (this.st !== S.PLAYING && this.st !== S.BUFFERING) return;
    this.freeze();
    this.setState(S.PAUSED);
  }
  seekTo(seconds: number) {
    if (this.lost()) return;
    const wasPlaying = this.st === S.PLAYING || this.st === S.BUFFERING;
    const to = Math.max(0, Math.min(DURATION, seconds));
    if (this.firstLoad !== null && this.fresh) {
      this.base = to;
      this.zeroUntil = 0;
      return this.open(false);
    }
    this.opening = 0;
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
    if (this.gone) return DURATION;
    if (this.fresh && performance.now() < this.zeroUntil) return 0;
    return this.loading() ? this.shown : this.time();
  }
  getDuration() {
    return this.id ? DURATION : 0;
  }
  getVideoLoadedFraction() {
    return this.loaded && this.st !== S.ENDED ? Math.min(1, (this.time() + 20) / DURATION) : 0;
  }
  getPlayerState() {
    return this.gone?.st ?? this.st;
  }
  getVideoData() {
    return { title: this.id ? `Test videosu ${this.id}` : "", video_id: this.id ?? "" };
  }
  destroy() {
    clearInterval(this.timer);
    document.removeEventListener("visibilitychange", this.onPage);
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
  setAgain(ms: number | null) {
    if (ms === null || (Number.isFinite(ms) && ms >= 0)) this.again = ms;
  }
  setReplay(ms: number | null) {
    if (ms === null || (Number.isFinite(ms) && ms >= 0)) this.replay = ms;
  }
  setStale(ms: number | null) {
    if (ms === null || (Number.isFinite(ms) && ms >= 0)) this.stale = ms;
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
      setAgain: (ms) => window.__zyFake?.player?.setAgain(ms),
      setReplay: (ms) => window.__zyFake?.player?.setReplay(ms),
      setStale: (ms) => window.__zyFake?.player?.setStale(ms),
      snapshot: () =>
        window.__zyFake?.player?.snapshot() ?? { state: -2, time: 0, videoId: null, unlocked: false },
    };
    return p;
  } as unknown as YTNamespace["Player"];
  window.YT = { Player };
}
