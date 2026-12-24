import { describe, expect, it } from "vitest";
import { DebugLog } from "../../src/lib/debug/measure";
import { createYouTubeAdapter, type YTPlayer } from "../../src/lib/media/adapters/youtube";
import {
  PS,
  SYNC_V2,
  SyncEngine,
  TICK_MS,
  type EngineOptions,
  type PlaybackState,
  type PlayerAdapter,
  type StartNote,
  type StartRecord,
} from "../../src/lib/sync/engine";

/**
 * ?debug=1&sync=v2: what is written down of a start (its whole time also when it was given again, what was
 * loaded and how late the checks ran on the way), which starts teach nothing, and what a start from the
 * end of the video teaches.
 */

const VID = "dQw4w9WgXcQ";
const OTHER = "9bZkp7q19f0";
const EPOCH = 1_700_000_000_000;

/** one clock and its timers */
function world() {
  const clock = { now: EPOCH };
  const timers: { at: number; n: number; fn: () => void }[] = [];
  let n = 0;
  const later = (fn: () => void, ms: number) => void timers.push({ at: clock.now + Math.max(0, ms), n: n++, fn });
  const pass = (ms: number) => {
    const end = clock.now + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at || a.n - b.n);
      if (!timers.length || timers[0].at > end) break;
      const next = timers.shift()!;
      clock.now = next.at;
      next.fn();
    }
    clock.now = end;
  };
  return { clock, later, pass };
}
type World = ReturnType<typeof world>;

interface Habits {
  /** the first load of a cued video: playVideo -> PLAYING (ms) */
  first: number;
  /** a start after a first load that was cut short (ms) */
  again: number;
  /** a start of a paused player (ms) */
  resume: number;
  /** from the video's end (ms) */
  replay: number;
  /** from there it says PLAYING this soon already (ms), and BUFFERING at once after that; null: only as it really plays */
  says: number | null;
  /** the browser refuses the next starts */
  refuse: boolean;
  /** how long after a cue it still answers for the video before: time, state and what is loaded (ms) */
  stale: number;
}

/**
 * YouTube's player as it was measured with an iPhone's user agent (on a computer): the first load of a
 * cued video takes long, and says BUFFERING from the beginning of the video, UNSTARTED from further on;
 * once it was cut short (a pause, a refusal, the page hidden under it) the video is all there, and the
 * next start takes no time, but only further on does the loaded share say so. A start given twice at
 * once is one load. In the moment a video is put there it answers nothing at all; then, after a cue,
 * for the video before (`stale`), but never so after a load that is to play at once. From the end of the
 * video it says PLAYING long before it plays (`says`). Told to play while it still answers for a video that
 * has ended, it starts that one again, until the cue ends it: the play is lost.
 */
class Tube implements PlayerAdapter {
  id: string | null = VID;
  log: string[] = [];
  /** what it says is loaded, as the page reads it; set by a test: that instead; null: no number */
  share: number | null | undefined = undefined;
  asked = 0;
  tell: (st: number) => void = () => {};
  /** YouTube's onAutoplayBlocked */
  refused: () => void = () => {};
  private st: number = PS.CUED;
  private base = 0;
  private since = 0;
  private fresh = true;
  /** the first load of this video has begun */
  private begun = false;
  private loading = false;
  private loaded = false;
  private run = 0;
  private old: { st: number; t: number; share: number; again?: boolean } | null = null;
  private put = 0;
  /** its load: when it was given, and when it plays */
  private opened = 0;
  private due = 0;
  /** where a start from the end goes */
  private place = 0;
  constructor(
    private readonly w: World,
    readonly h: Habits,
  ) {}
  private now() {
    return this.w.clock.now;
  }
  private real() {
    return this.st === PS.PLAYING ? this.base + (this.now() - this.since) / 1000 : this.base;
  }
  private after(ms: number, fn: () => void) {
    const run = this.run;
    this.w.later(() => {
      if (run === this.run) fn();
    }, ms);
  }
  private set(st: number) {
    if (st === this.st) return;
    this.base = this.real();
    this.since = this.now();
    this.st = st;
    if (st === PS.PLAYING) this.loaded = true;
    this.tell(st);
  }
  private open(plain: boolean) {
    if (!this.loading || this.now() - this.opened > 50) {
      this.opened = this.now();
      this.due = this.now() + (this.begun ? this.h.again : this.h.first);
    }
    const ms = this.due - this.now();
    this.run++;
    this.old = null;
    this.loading = true;
    if (!this.begun || this.h.refuse) {
      this.set(PS.UNSTARTED);
      this.set(PS.BUFFERING);
      if (!plain) this.set(PS.UNSTARTED);
    }
    this.begun = true;
    if (this.h.refuse)
      return this.after(300, () => {
        this.loading = false;
        this.set(PS.UNSTARTED);
        this.refused();
      });
    this.after(ms, () => {
      this.loading = this.fresh = false;
      this.set(PS.PLAYING);
    });
  }
  /** the page is hidden: a load ends, what plays is paused */
  hide() {
    this.run++;
    if (this.loading) this.cut();
    else if (this.st === PS.PLAYING) this.set(PS.PAUSED);
  }
  private cut() {
    this.loading = false;
    if (this.base > 0) this.loaded = true;
    this.set(PS.UNSTARTED);
  }
  /** the video comes to its end */
  end() {
    this.run++;
    this.fresh = false;
    this.set(PS.ENDED);
    this.base = 600;
    this.place = 0;
  }
  /** a play or a seek that the video before takes, which has ended */
  private lost(): boolean {
    const old = this.old;
    if (!old || this.mute() || (old.st !== PS.ENDED && !old.again)) return false;
    if (!old.again)
      this.after(this.h.says ?? 30, () => {
        if (this.old !== old) return;
        for (const st of [PS.PLAYING, PS.BUFFERING]) this.tell((old.st = st));
      });
    old.again = true;
    return true;
  }
  ready() {
    return true;
  }
  loadVideo(id: string, start: number, autoplay: boolean) {
    this.log.push(`load:${start.toFixed(2)}:${autoplay ? "auto" : "cue"}`);
    this.old = { st: this.st, t: this.real(), share: this.says() };
    this.put = this.now();
    this.run++;
    this.id = id;
    this.base = start;
    this.fresh = true;
    this.begun = this.loading = this.loaded = false;
    this.st = PS.CUED;
    if (autoplay) this.open(true);
    else
      this.after(this.h.stale, () => {
        this.old = null;
        this.tell(PS.CUED);
      });
  }
  play() {
    this.log.push("play");
    if (this.lost()) return;
    if (this.loading || this.st === PS.PLAYING || this.st === PS.BUFFERING) return;
    if (this.fresh) return this.open(true);
    this.run++;
    const ms = this.st === PS.ENDED ? this.h.replay : this.h.resume;
    if (this.st !== PS.ENDED) this.set(PS.BUFFERING);
    else {
      this.base = this.place;
      if (this.h.says !== null)
        this.after(this.h.says, () => {
          this.set(PS.PLAYING);
          this.set(PS.BUFFERING);
        });
    }
    this.after(ms, () => this.set(PS.PLAYING));
  }
  pause() {
    this.log.push("pause");
    this.run++;
    if (this.loading) this.cut();
    else if (this.st === PS.PLAYING || this.st === PS.BUFFERING) this.set(PS.PAUSED);
  }
  seek(t: number) {
    this.log.push(`seek:${t.toFixed(2)}`);
    if (this.lost()) return;
    if (this.fresh) {
      this.base = t;
      return this.open(false);
    }
    if (this.st === PS.PLAYING || this.st === PS.BUFFERING) {
      this.run++;
      this.set(PS.BUFFERING);
      this.after(300, () => this.set(PS.PLAYING));
    }
    if (this.st === PS.ENDED) this.place = t;
    else this.base = t;
  }
  /** a video was put there this very moment: no time, no state, no share (what the adapter makes of that) */
  private mute() {
    return this.now() === this.put;
  }
  timeKnown() {
    return !this.mute();
  }
  currentTime() {
    return this.mute() ? 0 : this.old ? this.old.t : this.real();
  }
  duration() {
    return 600;
  }
  state() {
    return this.mute() ? PS.UNSTARTED : this.old ? this.old.st : this.st;
  }
  videoId() {
    return this.id;
  }
  private says() {
    return this.loaded && this.st !== PS.ENDED ? Math.min(1, (this.real() + 20) / 600) : 0;
  }
  loadedFraction(): number | null {
    this.asked++;
    if (this.share !== undefined) return this.share;
    return this.mute() ? null : this.old ? this.old.share : this.says();
  }
}

/** a phone in ?debug=1&sync=v2 (unless `engine` says otherwise), as the page builds it */
function phone(w: World, habits: Partial<Habits> = {}, engineOptions: Partial<EngineOptions> = {}, ticks = true) {
  const player = new Tube(w, { first: 1000, again: 80, resume: 250, replay: 30, says: null, refuse: false, stale: 0, ...habits });
  const published: PlaybackState[] = [];
  const page = { hidden: false };
  let n = 0;
  const now = () => w.clock.now;
  const mono = () => w.clock.now - EPOCH + 10_000;
  let probe: () => ReturnType<SyncEngine["debugInfo"]> | null = () => null;
  const debug = new DebugLog({
    device: "dev-a",
    slot: "yigit",
    newId: () => `p-${++n}`,
    send: () => {},
    mono,
    wall: now,
    srv: now,
    probe: () => probe(),
    tab: "taba",
    build: "abc1234",
  });
  const engine = new SyncEngine({
    device: "dev-a",
    slot: "yigit",
    now,
    mono,
    newId: () => `a-${++n}`,
    schedule: w.later,
    hidden: () => page.hidden,
    publish: (s) => published.push(s),
    trace: (e) => debug.onTrace(e),
    syncV2: true,
    ...engineOptions,
  } as EngineOptions);
  probe = () => engine.debugInfo();
  player.tell = (st) => engine.onPlayerState(st);
  const tick = () => {
    engine.tick();
    w.later(tick, TICK_MS);
  };
  if (ticks) w.later(tick, TICK_MS);
  return {
    engine,
    player,
    debug,
    published,
    page,
    /** what an iPhone does as the page is hidden, and as it comes back (the page then applies the room once more) */
    hide: () => {
      page.hidden = true;
      player.hide();
      engine.onHidden();
    },
    show: () => {
      page.hidden = false;
      engine.resync();
    },
    v2: () => engine.debugInfo().v2!,
    last: () => engine.debugInfo().v2!.starts.at(-1)!,
    /** the newest start, as copied from the panel */
    copied: () => debug.toJSON().v2!.starts.at(-1)!,
  };
}

let ids = 0;
/** the other phone's state */
const other = (w: World, p: Partial<PlaybackState>): PlaybackState => ({
  videoId: VID,
  playing: false,
  pos: 0,
  at: w.clock.now,
  eventId: `r-${++ids}`,
  by: "zumra",
  device: "dev-b",
  ...p,
});
const COLD: StartNote = { ver: SYNC_V2.version, kind: "cold", lead: 1300, learned: false };

/** the room holds the video paused at `pos` on a page just opened; three quiet seconds later */
function opened(habits: Partial<Habits> = {}, pos = 0, engineOptions: Partial<EngineOptions> = {}, ticks = true) {
  const w = world();
  const r = phone(w, habits, engineOptions, ticks);
  r.engine.applyRemote(other(w, { pos }), "db");
  r.engine.attach(r.player);
  w.pass(3000);
  r.player.log.length = 0;
  return { w, ...r };
}
type Phone = ReturnType<typeof opened>;

/** our first start at `pos` taught 1000 ms: the next first start is planned with that */
function taught(habits: Partial<Habits> = {}, pos = 0) {
  const r = opened(habits, pos);
  r.engine.play();
  r.w.pass(3000);
  expect(r.v2()).toMatchObject({ samples: { cold: 1 }, leads: { cold: 1 } });
  return r;
}
/** both phones go on to another video, which is cued */
function next(r: Phone, pos = 0) {
  r.engine.applyRemote(other(r.w, { videoId: r.player.id === VID ? OTHER : VID, pos }));
  r.w.pass(3000);
}

/** what became of a start, without when and why it was made */
const outcome = (x: StartRecord) => ({ kind: x.kind, ms: x.ms, shown: x.shown, retries: x.retries, end: x.end, pool: x.pool, skipped: x.skipped });

describe("the start's whole time (a start that was given again)", () => {
  it("from the first playVideo to PLAYING; the further tries stand apart, the end stays 'retry', and nothing is learned from it", () => {
    const r = opened({ first: 1900 }, 33.7);
    r.engine.play();
    r.w.pass(1249);
    expect(outcome(r.last())).toEqual({ kind: "cold", ms: null, shown: null, retries: [], end: null, pool: null, skipped: null });
    r.w.pass(1); // the first check after the command's quiet time: YouTube still says UNSTARTED
    expect(outcome(r.last())).toEqual({ kind: "cold", ms: null, shown: null, retries: [1250], end: "retry", pool: null, skipped: null });
    expect(r.copied()).toMatchObject({ playingMs: null, retriesMs: [1250], end: "retry", notLearned: null });
    r.w.pass(650);
    expect(r.player.state()).toBe(PS.PLAYING);
    expect(outcome(r.last())).toEqual({ kind: "cold", ms: null, shown: 1900, retries: [1250], end: "retry", pool: null, skipped: "retry" });
    expect(r.copied()).toMatchObject({ playingMs: 1900, retriesMs: [1250], slow: null, pool: null, notLearned: "retry", end: "retry" });
    // the rule for the second playVideo is what it was, and the pool is as if this start had never been
    expect(r.player.log).toEqual(["seek:33.70", "play", "play"]);
    expect(r.v2()).toMatchObject({ samples: { cold: 0, resume: 0, resumeSeek: 0, afterSeek: 0 }, leads: { cold: 1.3 } });
    r.w.pass(4000);
    expect(r.last().shown).toBe(1900); // nothing later is taken for it
  });

  it("two further tries, and the question on the screen: it is measured until the picture comes", () => {
    const r = opened({ first: 2800, again: 2000 }, 33.7);
    r.engine.play();
    r.w.pass(4300);
    // the second one sends the player to where the room is by then, which begins the load anew
    expect(r.player.log).toEqual(["seek:33.70", "play", "play", "seek:35.15", "play"]);
    expect(r.engine.snapshot().needsTap).toBe(true);
    expect(outcome(r.last())).toMatchObject({ shown: null, retries: [1250, 2750], end: "retry" });
    r.w.pass(2000);
    expect(r.engine.snapshot().needsTap).toBe(false);
    expect(outcome(r.v2().starts[0])).toMatchObject({ ms: null, shown: 2750 + 2000, retries: [1250, 2750], end: "retry", skipped: "retry" });
    expect(r.v2().samples.cold).toBe(0);
  });

  it("the other phone's play and a resume are measured the same way", () => {
    const heard = opened({ first: 1700 }, 33.7);
    heard.engine.applyRemote(other(heard.w, { pos: 33.7, playing: true, at: heard.w.clock.now + 1200, start: COLD }));
    heard.w.pass(3000);
    expect(heard.v2().starts.map(outcome)).toEqual([
      { kind: "cold", ms: null, shown: 1700, retries: [1250], end: "retry", pool: null, skipped: "retry" },
    ]);

    const again = opened();
    again.engine.play();
    again.w.pass(3000);
    again.engine.pause();
    again.w.pass(3000);
    // a resume that shows nothing at first: the player still says PAUSED at the first check
    const play = again.player.play.bind(again.player);
    again.player.play = () => again.w.later(play, 1600);
    again.engine.play();
    again.w.pass(1650 + 250);
    expect(outcome(again.last())).toEqual({ kind: "resume", ms: null, shown: 1850, retries: [1250], end: "retry", pool: null, skipped: "retry" });
    expect(again.v2().samples).toMatchObject({ cold: 1, resume: 0 });
  });

  it("whatever else comes before the picture ends the measurement: a later PLAYING is not that start's", () => {
    const cases: [string, (r: Phone) => void, (r: Phone) => void][] = [
      ["our pause", (r) => r.engine.pause(), (r) => r.engine.play()],
      // a while later YouTube's own button, which begins no start of ours
      ["the room's pause", (r) => r.engine.applyRemote(other(r.w, { pos: 33.7 })), (r) => (r.w.pass(3000), r.player.play())],
      ["our seek", (r) => r.engine.seekTo(50), () => {}],
      ["a new video", (r) => r.engine.applyRemote(other(r.w, { videoId: OTHER, playing: true })), () => {}],
      ["the user's tap", (r) => r.engine.unlock(), () => {}],
      ["the other phone's new play", (r) => r.engine.applyRemote(other(r.w, { pos: 70, playing: true })), () => {}],
      ["a new player", (r) => (r.engine.detach(), r.engine.attach(r.player)), () => {}],
    ];
    for (const [what, first, then] of cases) {
      const r = opened({ first: 2400 }, 33.7);
      r.engine.play();
      r.w.pass(1600);
      expect(r.last().retries, what).toEqual([1250]);
      first(r);
      r.w.pass(300);
      then(r);
      r.w.pass(6000);
      expect(r.player.state(), what).toBe(PS.PLAYING);
      expect(outcome(r.v2().starts[0]), what).toEqual({ kind: "cold", ms: null, shown: null, retries: [1250], end: "retry", pool: null, skipped: null });
      const n = r.v2().starts[0].readings.length;
      expect(n, what).toBeLessThan(9);
      r.w.pass(3000);
      expect(r.v2().starts[0].readings.length, what).toBe(n);
    }

    // the other phone's seek, while it says BUFFERING: no new start, but another place to come up at
    const moved = opened();
    moved.engine.play();
    moved.w.pass(3000);
    moved.engine.pause();
    moved.w.pass(3000);
    const play = moved.player.play.bind(moved.player);
    moved.player.play = () => moved.w.later(play, 1600);
    moved.engine.play();
    moved.w.pass(1650);
    expect([moved.last().retries, moved.player.state()]).toEqual([[1250], PS.BUFFERING]);
    moved.engine.applyRemote(other(moved.w, { pos: 100, playing: true }));
    moved.w.pass(5000);
    expect(moved.player.state()).toBe(PS.PLAYING);
    expect(moved.v2().starts.map((x) => [x.end, x.shown])).toEqual([
      ["playing", null],
      ["retry", null],
    ]);

    // a new player with the question on the screen, which the user answers on the video itself
    const fresh = opened({ first: 2800, again: 2000 }, 33.7);
    fresh.engine.play();
    fresh.w.pass(4300);
    expect(fresh.engine.snapshot().needsTap).toBe(true);
    fresh.engine.detach();
    fresh.player.tell = () => {};
    const player = new Tube(fresh.w, fresh.player.h);
    player.tell = (st) => fresh.engine.onPlayerState(st);
    fresh.engine.attach(player);
    fresh.w.pass(5000);
    player.play();
    fresh.w.pass(4000);
    expect(player.state()).toBe(PS.PLAYING);
    expect(fresh.v2().starts.map((x) => [x.end, x.shown])).toEqual([["retry", null]]);
  });

  it("the browser refuses the start, and the try after it, and the user taps the video itself: all of it stands in one record", () => {
    const r = opened({ refuse: true });
    r.engine.applyRemote(other(r.w, { playing: true, at: r.w.clock.now + 1300, start: COLD }));
    r.w.pass(300);
    r.engine.onAutoplayBlocked();
    r.w.pass(4000);
    expect(r.engine.snapshot().needsTap).toBe(true);
    // the room's play counts as a try itself, so there was one more
    expect(outcome(r.last())).toEqual({ kind: "cold", ms: null, shown: null, retries: [1250], end: "retry", pool: null, skipped: null });
    r.player.h.refuse = false;
    r.player.play();
    r.w.pass(1000);
    expect(r.last().blocked).toBe(300);
    expect(outcome(r.last())).toEqual({ kind: "cold", ms: null, shown: 4380, retries: [1250], end: "retry", pool: null, skipped: "retry" });
  });

  it("given again, and the page hidden meanwhile: the end says the one, the reason the other", () => {
    // it comes up behind the hidden page
    const behind = opened({ first: 1900 }, 33.7);
    behind.engine.play();
    behind.w.pass(1500);
    behind.page.hidden = true;
    behind.engine.onHidden();
    behind.w.pass(2000);
    expect(outcome(behind.last())).toEqual({ kind: "cold", ms: null, shown: 1900, retries: [1250], end: "retry", pool: null, skipped: "hidden" });

    // the hidden page ended its load, and the first check after the return gives it again, before the page applies the
    // room: it plays at once, but not because it was given again
    const back = opened({ first: 1100, again: 80 }, 33.7);
    back.engine.play();
    back.w.pass(500);
    back.hide();
    back.w.pass(12_000);
    back.page.hidden = false;
    back.w.pass(1000);
    expect(outcome(back.last())).toEqual({ kind: "cold", ms: null, shown: 12_830, retries: [12_750], end: "retry", pool: null, skipped: "hidden" });
    expect(back.copied()).toMatchObject({ playingMs: 12_830, retriesMs: [12_750], end: "retry", notLearned: "hidden" });
    expect(back.v2().samples.cold).toBe(0);

    // hidden for a moment after that try, while it says BUFFERING: that went on, and it comes up in sight; unless a
    // check came late meanwhile (the page was held up)
    for (const late of [0, 60]) {
      const r = opened({ first: 60_000 }, 33.7, {}, false);
      r.engine.tick();
      r.engine.play();
      const at = (ms: number, fn: () => void) => r.w.later(fn, ms);
      for (const ms of [250, 500, 750, 1000, 1250, 1500 + late, 1750 + late]) at(ms, () => r.engine.tick());
      at(1300, () => r.engine.onPlayerState(PS.BUFFERING));
      at(1400, () => {
        r.page.hidden = true;
        r.engine.onHidden();
      });
      at(1600, () => (r.page.hidden = false));
      at(2000, () => r.engine.onPlayerState(PS.PLAYING));
      r.w.pass(2000);
      expect(outcome(r.last()), String(late)).toMatchObject({ shown: 2000, retries: [1250], end: "retry", skipped: late ? "hidden" : "retry" });
    }
  });

  it("a further try and the reading its check took carry the same time, also where the clock goes on within a check", () => {
    const w = world();
    let calls = 0;
    const r = { w, ...phone(w, { first: 1900 }, { mono: () => w.clock.now - EPOCH + 10_000 + ++calls / 1000 }) };
    r.engine.applyRemote(other(w, { pos: 33.7 }), "db");
    r.engine.attach(r.player);
    w.pass(3000);
    r.engine.play();
    w.pass(3000);
    const { retries, readings } = r.last();
    expect(retries).toHaveLength(1);
    expect(retries[0]).toBeCloseTo(1250, 0);
    expect(readings.map((x) => x.ms)).toContain(retries[0]);
  });

  it("a start that comes up by itself has no further tries, and its time is where it was", () => {
    const r = opened({ first: 1100 }, 33.7);
    r.engine.play();
    r.w.pass(3000);
    expect(outcome(r.last())).toEqual({ kind: "cold", ms: 1100, shown: null, retries: [], end: "playing", pool: "cold", skipped: null });
    expect(r.copied()).toMatchObject({ playingMs: 1100, retriesMs: [], notLearned: null, end: "playing", pool: "cold" });
    expect(r.player.log).toEqual(["seek:33.70", "play"]);
    // and for the other phone's play, whose own seek is not taken for a load before it
    const heard = opened({ first: 1100 }, 33.7);
    const seek = heard.player.seek.bind(heard.player);
    heard.player.seek = (t) => {
      seek(t);
      heard.player.share = 0.02;
    };
    heard.engine.applyRemote(other(heard.w, { pos: 33.7, playing: true, at: heard.w.clock.now + 1250, start: COLD }));
    expect(heard.last().readings).toEqual([{ ms: 0, loaded: 0, tickDelay: null }]);
    heard.w.pass(3000);
    expect(heard.player.log).toEqual(["seek:33.75", "play"]);
    expect(outcome(heard.last())).toEqual({ kind: "cold", ms: 1100, shown: null, retries: [], end: "playing", pool: "cold", skipped: null });
  });
});

describe("which starts teach nothing", () => {
  it("the page hidden under a first load, and back: its 64 to 111 ms do not plan the next first start, what was learned does", () => {
    for (const [again, pos] of [
      [64, 0],
      [111, 0],
      [80, 33.7],
    ]) {
      const r = taught({ again });
      next(r, pos);
      r.engine.play();
      r.w.pass(500);
      r.hide();
      r.w.pass(1500);
      r.show();
      r.w.pass(3000);
      expect(r.player.state()).toBe(PS.PLAYING);
      const [, cut, back] = r.v2().starts;
      expect(outcome(cut)).toMatchObject({ kind: "cold", ms: null, end: "restart", skipped: null });
      expect(outcome(back)).toEqual({ kind: "cold", ms: again, shown: null, retries: [], end: "playing", pool: null, skipped: "earlierLoad" });
      expect(r.copied()).toMatchObject({ playingMs: again, notLearned: "earlierLoad", pool: null });
      expect(r.v2()).toMatchObject({ samples: { cold: 1 }, leads: { cold: 1 } });
      // the next first start is planned with the one it learned from, and teaches again
      next(r);
      r.engine.play();
      expect(r.v2().last).toMatchObject({ kind: "cold", lead: 1 });
      r.w.pass(3000);
      expect(outcome(r.last())).toMatchObject({ ms: 1000, pool: "cold", skipped: null });
      expect(r.v2().samples.cold).toBe(2);
    }
  });

  it("nor, on a phone that has learned nothing yet, does it take the place of the first estimate", () => {
    const r = opened({ again: 90 });
    r.engine.play();
    r.w.pass(400);
    r.hide();
    r.w.pass(900);
    r.show();
    r.w.pass(3000);
    expect(r.v2()).toMatchObject({ samples: { cold: 0 }, leads: { cold: 1.3 } });
  });

  it("a load cut short by a pause at its beginning, and one the browser had refused, teach nothing either", () => {
    // YouTube's own button: paused under its first load, and our Play a little later
    const paused = taught();
    next(paused);
    paused.engine.play();
    paused.w.pass(500);
    paused.player.pause();
    paused.engine.play();
    paused.w.pass(3000);
    expect(outcome(paused.last())).toMatchObject({ kind: "cold", ms: 80, skipped: "earlierLoad" });

    const refused = opened({ refuse: true });
    refused.engine.applyRemote(other(refused.w, { playing: true, at: refused.w.clock.now + 1300, start: COLD }));
    refused.w.pass(600);
    refused.engine.applyRemote(other(refused.w, { at: refused.w.clock.now + 1400 }));
    refused.w.pass(2000);
    refused.player.h.refuse = false;
    refused.engine.play();
    refused.w.pass(3000);
    expect(refused.player.log).toEqual(["play", "pause", "seek:0.00", "play"]); // it does not say CUED: placed, as before
    expect(outcome(refused.last())).toMatchObject({ kind: "cold", ms: 80, end: "playing", skipped: "earlierLoad" });
    expect(refused.v2().samples.cold).toBe(0);

    // YouTube's own button began that load, and nothing of ours: the same, whichever of its states was told
    for (const said of [PS.BUFFERING, PS.PLAYING]) {
      const theirs = opened();
      theirs.player.tell = () => {};
      theirs.player.play();
      theirs.engine.onPlayerState(said);
      theirs.w.pass(200);
      theirs.player.pause();
      theirs.engine.applyRemote(other(theirs.w, { at: theirs.w.clock.now + 1400 }));
      theirs.w.pass(3000);
      expect(theirs.player.state()).toBe(PS.UNSTARTED);
      theirs.player.tell = (st) => theirs.engine.onPlayerState(st);
      theirs.engine.play();
      theirs.w.pass(3000);
      expect(outcome(theirs.last()), String(said)).toMatchObject({ kind: "cold", ms: 80, skipped: "earlierLoad" });
      expect(theirs.v2().samples.cold).toBe(0);
    }

    expect(paused.v2()).toMatchObject({ samples: { cold: 1 }, leads: { cold: 1 } });
  });

  it("real first starts go on teaching: a video cued after another one played, one cued anew after a start cut short, a page hidden before the first Play", () => {
    const after = taught({ stale: 260 });
    next(after);
    after.engine.play();
    after.w.pass(3000);
    expect(outcome(after.last())).toMatchObject({ kind: "cold", ms: 1000, pool: "cold", skipped: null });
    expect(after.v2().samples.cold).toBe(2);

    // played before YouTube tells of the cue: it answers for the video before, some of which is loaded
    const soon = opened({ stale: 260 }, 33.7);
    soon.engine.play();
    soon.w.pass(500);
    soon.engine.pause();
    soon.w.pass(1000);
    soon.engine.applyRemote(other(soon.w, { videoId: OTHER }));
    soon.w.pass(100);
    expect([soon.player.videoId(), soon.player.state()]).toEqual([OTHER, PS.UNSTARTED]);
    expect(soon.player.loadedFraction()).toBeCloseTo(53.7 / 600, 6);
    soon.engine.play();
    expect(soon.last().readings).toEqual([{ ms: 0, loaded: null, tickDelay: null }]);
    soon.w.pass(3000);
    expect(outcome(soon.last())).toMatchObject({ kind: "cold", ms: 1000, pool: "cold", skipped: null });

    const anew = taught();
    next(anew);
    anew.engine.play();
    anew.w.pass(500);
    anew.engine.pause();
    anew.w.pass(1000);
    anew.engine.applyRemote(other(anew.w, { videoId: anew.player.id!, pos: 60 })); // cued there
    anew.w.pass(2000);
    expect(anew.player.state()).toBe(PS.CUED);
    anew.engine.play();
    anew.w.pass(3000);
    expect(outcome(anew.last())).toMatchObject({ kind: "cold", ms: 1000, pool: "cold", skipped: null });

    // YouTube says UNSTARTED of the new video just before CUED: that is no load
    const told = opened({ stale: 300 });
    told.engine.applyRemote(other(told.w, { videoId: OTHER }));
    told.w.pass(290);
    told.player.state = () => PS.UNSTARTED;
    told.engine.onPlayerState(PS.UNSTARTED);
    told.engine.play();
    delete (told.player as Partial<Tube>).state;
    told.w.pass(4000);
    expect(outcome(told.last())).toMatchObject({ kind: "cold", ms: 1000, pool: "cold", skipped: null });

    const waited = opened({ first: 1100 });
    waited.hide();
    waited.w.pass(2000);
    waited.show();
    waited.w.pass(2000);
    waited.engine.play();
    waited.w.pass(3000);
    expect(outcome(waited.last())).toMatchObject({ ms: 1100, pool: "cold", skipped: null });
  });

  it("a start given again a moment later, or after a load that was to play at once, is not a whole first load either; a new player's is", () => {
    // the other phone presses Play as well: this player was told to play 60 ms ago, and still says CUED
    const both = opened();
    both.player.state = () => PS.CUED;
    both.player.tell = () => {};
    both.engine.play();
    both.w.pass(60);
    both.engine.applyRemote(other(both.w, { playing: true, at: both.w.clock.now + 1300, start: COLD }));
    both.w.pass(60);
    delete (both.player as Partial<Tube>).state;
    both.player.tell = (st) => both.engine.onPlayerState(st);
    both.w.pass(3000);
    expect(both.v2().starts.map(outcome)).toMatchObject([
      { end: "restart", skipped: null },
      { ms: 940, end: "playing", pool: null, skipped: "earlierLoad" },
    ]);

    // the room played on when this phone went to its video; the browser stopped that, and nothing was told
    const loaded = opened({ refuse: true });
    loaded.player.tell = () => {};
    loaded.engine.applyRemote(other(loaded.w, { videoId: OTHER, playing: true }));
    loaded.w.pass(1000);
    expect([loaded.player.log.at(-1), loaded.player.state()]).toEqual(["load:0.00:auto", PS.UNSTARTED]);
    loaded.player.h.refuse = false;
    loaded.player.tell = (st) => loaded.engine.onPlayerState(st);
    loaded.engine.applyRemote(other(loaded.w, { videoId: OTHER, playing: true, start: COLD }));
    loaded.w.pass(3000);
    expect(outcome(loaded.last())).toMatchObject({ kind: "cold", ms: 80, skipped: "earlierLoad" });

    // ... but a player made anew has all of it to load, also while it says UNSTARTED, before its first CUED
    for (const [id, first] of [
      [VID, PS.CUED],
      [VID, PS.UNSTARTED],
      [OTHER, PS.CUED],
    ] as const) {
      const fresh = opened({ stale: 260 });
      fresh.engine.play();
      fresh.w.pass(500);
      fresh.engine.pause();
      fresh.w.pass(1000);
      if (id === OTHER) fresh.engine.applyRemote(other(fresh.w, { videoId: id })); // cued on the old one, which never says so
      fresh.engine.detach();
      fresh.player.tell = () => {};
      const player = new Tube(fresh.w, { ...fresh.player.h, first: 1200 });
      player.id = id;
      player.state = () => first;
      fresh.engine.attach(player);
      fresh.w.pass(3000);
      player.state = () => PS.UNSTARTED;
      fresh.engine.play();
      delete (player as Partial<Tube>).state;
      player.tell = (st) => fresh.engine.onPlayerState(st);
      expect(fresh.last().readings).toEqual([{ ms: 0, loaded: 0, tickDelay: null }]);
      fresh.w.pass(3000);
      expect(outcome(fresh.last())).toMatchObject({ kind: "cold", ms: 1200, pool: "cold", skipped: null });
    }
  });

  it("the page comes back to a room that plays by now, which gives the start twice at once: a whole first load, and it teaches", () => {
    /** hidden while the other phone pressed Play (or put on another video as well): the room's state, then the return, `gap` ms apart */
    const back = (gap: number, videoId = VID) => {
      const r = opened({ first: 1100, stale: 90 }, 33.7);
      r.hide();
      r.w.pass(2000);
      r.page.hidden = false;
      r.engine.applyRemote(other(r.w, { videoId, pos: 33.7, playing: true, at: r.w.clock.now - 500, start: COLD }), "db");
      r.w.pass(gap);
      r.engine.resync();
      r.w.pass(3000);
      return r;
    };
    for (const gap of [0, 5, 20]) {
      const r = back(gap);
      expect(r.v2().starts.map(outcome), String(gap)).toEqual([
        { kind: "cold", ms: null, shown: null, retries: [], end: "restart", pool: null, skipped: null },
        { kind: "cold", ms: 1100 - gap, shown: null, retries: [], end: "playing", pool: "cold", skipped: null },
      ]);
      expect(r.v2()).toMatchObject({ samples: { cold: 1 }, leads: { cold: (1100 - gap) / 1000 } });
    }
    // one more moment, and it is not the whole of it any more
    expect(outcome(back(21).last())).toMatchObject({ ms: 1079, pool: null, skipped: "earlierLoad" });

    // its load had begun before the page was hidden: both of them find it there (at the video's beginning no share says so)
    for (const pos of [0, 33.7]) {
      const cut = opened({ first: 1100 }, pos);
      cut.engine.play();
      cut.w.pass(500);
      cut.hide();
      cut.w.pass(3000);
      cut.page.hidden = false;
      cut.engine.applyRemote(other(cut.w, { pos, playing: true, start: COLD }), "db");
      cut.engine.resync();
      cut.w.pass(3000);
      expect(cut.v2().starts.slice(-2).map(outcome), String(pos)).toMatchObject([
        { kind: "cold", end: "restart", pool: null, skipped: null },
        { kind: "cold", ms: 80, end: "playing", pool: null, skipped: "earlierLoad" },
      ]);
      expect(cut.v2().starts.at(-1)!.readings[0].loaded! > 0, String(pos)).toBe(pos > 0);
      expect(cut.v2()).toMatchObject({ samples: { cold: 0 }, leads: { cold: 1.3 } });
    }

    // another video: the room's state loads it, to play at once
    const next = back(0, OTHER);
    expect(next.player.log[0]).toBe("load:34.20:auto");
    expect(outcome(next.last())).toMatchObject({ kind: "cold", ms: 1100, end: "playing", pool: "cold", skipped: null });
  });

  it("a load that YouTube's own button had begun before the page got the player is no first load either", () => {
    for (const cut of [true, false]) {
      const w = world();
      const r = { w, ...phone(w, { first: 1000 }) };
      r.engine.applyRemote(other(w, {}), "db");
      r.player.tell = () => {};
      r.player.play(); // the page has not got it yet, and hears nothing
      if (!cut) w.pass(2000);
      r.player.tell = (st) => r.engine.onPlayerState(st);
      expect(r.player.state()).toBe(cut ? PS.BUFFERING : PS.PLAYING);
      r.engine.attach(r.player); // the room is paused: so is the player now
      w.pass(3000);
      expect(r.player.state()).toBe(cut ? PS.UNSTARTED : PS.PAUSED);
      r.engine.play();
      w.pass(3000);
      expect(outcome(r.last())).toMatchObject(cut ? { kind: "cold", ms: 80, pool: null, skipped: "earlierLoad" } : { kind: "resume", ms: 250, pool: "resume", skipped: null });
      expect(r.v2().samples.cold).toBe(0);
    }
  });

  it("YouTube says that part of the video is loaded, whoever loaded it: that is no first start; no number is no sign", () => {
    const start = (share: number | null) => {
      const r = opened();
      r.player.share = share;
      r.engine.play();
      r.w.pass(3000);
      return outcome(r.last());
    };
    expect(start(0.0002)).toMatchObject({ ms: 1000, pool: null, skipped: "earlierLoad" });
    expect(start(1)).toMatchObject({ pool: null, skipped: "earlierLoad" });
    expect(start(0)).toMatchObject({ pool: "cold", skipped: null });
    expect(start(null)).toMatchObject({ pool: "cold", skipped: null });
  });

  it("a paused player always has its place loaded: a resume teaches as before, whatever is loaded", () => {
    const r = taught();
    r.engine.pause();
    r.w.pass(2000);
    r.engine.play();
    expect(r.last().readings[0].loaded).toBeGreaterThan(0);
    r.w.pass(2000);
    expect(outcome(r.last())).toMatchObject({ kind: "resume", ms: 250, pool: "resume", skipped: null });
  });

  it("the page hidden while a start runs: of any kind, it teaches nothing, the seek window included", () => {
    // it plays on behind the hidden page (a computer's tab): the time is right, but it is not to count
    const behind = taught();
    behind.engine.pause();
    behind.w.pass(2000);
    behind.engine.seekTo(100);
    behind.w.pass(100);
    behind.player.h.resume = 900;
    behind.engine.play();
    behind.w.pass(200);
    behind.page.hidden = true;
    behind.engine.onHidden();
    behind.w.pass(1000);
    expect(outcome(behind.last())).toEqual({ kind: "resume", ms: 900, shown: null, retries: [], end: "playing", pool: null, skipped: "hidden" });
    expect(behind.last().slow).toBe(true);
    expect(behind.v2()).toMatchObject({ samples: { cold: 1, resume: 0, resumeSeek: 0, afterSeek: 0 }, window: { ms: 0, obs: [] } });
    // hidden for a moment only, and in sight again as it comes up: the same
    behind.page.hidden = false;
    behind.engine.resync();
    behind.w.pass(1000);
    behind.engine.pause();
    behind.w.pass(2000);
    behind.engine.play();
    behind.w.pass(200);
    behind.page.hidden = true;
    behind.engine.onHidden();
    behind.w.pass(200);
    behind.page.hidden = false;
    behind.w.pass(1000);
    expect(outcome(behind.last())).toMatchObject({ kind: "resume", ms: 900, pool: null, skipped: "hidden" });

    /** the page out of sight for a moment, 200 ms into a start that takes 900 */
    const glance = (r: Phone) => {
      r.w.pass(200);
      r.page.hidden = true;
      r.engine.onHidden();
      r.w.pass(200);
      r.page.hidden = false;
      r.w.pass(1500);
    };
    // the other phone's play from somewhere else
    const moved = taught();
    moved.engine.pause();
    moved.w.pass(3000);
    moved.player.h.resume = 900;
    moved.engine.applyRemote(other(moved.w, { pos: 200, playing: true }));
    glance(moved);
    expect(outcome(moved.last())).toMatchObject({ kind: "resumeSeek", ms: 900, pool: null, skipped: "hidden" });
    expect(moved.v2().samples.resumeSeek).toBe(0);
    // soon after a seek, once it is known that such a start is slow
    const soon = taught();
    soon.player.h.resume = 900;
    for (const to of [100, 150]) {
      soon.engine.pause();
      soon.w.pass(2000);
      soon.engine.seekTo(to);
      soon.w.pass(300);
      soon.engine.play();
      soon.w.pass(3000);
    }
    soon.engine.pause();
    soon.w.pass(2000);
    soon.engine.seekTo(300);
    soon.w.pass(100);
    const { samples, window } = soon.v2();
    expect(samples.afterSeek).toBeGreaterThan(0);
    soon.engine.play();
    glance(soon);
    expect(outcome(soon.last())).toMatchObject({ kind: "afterSeek", ms: 900, pool: null, skipped: "hidden" });
    expect(soon.v2()).toMatchObject({ samples, window });

    // given while the page was hidden already
    const away = opened();
    away.page.hidden = true;
    away.engine.onHidden();
    away.engine.applyRemote(other(away.w, { playing: true, at: away.w.clock.now + 1300, start: COLD }));
    away.w.pass(500);
    away.page.hidden = false;
    away.w.pass(2000);
    expect(outcome(away.last())).toMatchObject({ kind: "cold", ms: 1000, pool: null, skipped: "hidden" });
  });

  it("a first load that says BUFFERING from before the page was hidden until it plays, in sight again, has run all the while: it teaches", () => {
    /** hidden from `from` to `to` (ms after our Play), the load going on */
    const run = (from: number, to: number, first = 2000, pos = 0) => {
      const r = opened({ first }, pos);
      r.engine.play();
      r.w.pass(from);
      r.page.hidden = true;
      r.engine.onHidden();
      r.w.pass(to - from);
      r.page.hidden = false;
      r.w.pass(5000);
      return outcome(r.v2().starts[0]);
    };
    expect(run(500, 1500)).toMatchObject({ ms: 2000, pool: "cold", skipped: null });
    expect(run(500, 2100)).toMatchObject({ ms: 2000, pool: null, skipped: "hidden" }); // it came up unseen
    // further on in the video it says UNSTARTED meanwhile: whether it went on cannot be told
    expect(run(100, 600, 1000, 33.7)).toMatchObject({ ms: 1000, retries: [], pool: null, skipped: "hidden" });

    // the hidden page ended it, and it began anew by itself: hidden once, and once more after that
    for (const twice of [false, true]) {
      const r = opened({ first: 60_000 });
      r.engine.play();
      const away = (ms: number) => {
        r.page.hidden = true;
        r.engine.onHidden();
        r.w.pass(ms);
        r.page.hidden = false;
      };
      r.w.pass(300);
      away(300);
      r.engine.onPlayerState(PS.UNSTARTED);
      r.engine.onPlayerState(PS.BUFFERING);
      r.w.pass(100);
      if (twice) away(100);
      r.w.pass(100);
      r.engine.onPlayerState(PS.PLAYING);
      expect(outcome(r.last()), String(twice)).toMatchObject({ ms: twice ? 900 : 800, pool: null, skipped: "hidden" });
    }
  });

  it("a page that is held up while it is hidden (slowed down, or standing still) may hear late that the video plays: that teaches nothing", () => {
    /**
     * a first load that says BUFFERING all the while, hidden from 300 to 2000 ms after our Play; `checks`: when the engine's
     * checks run (ms after it); the page hears PLAYING at `ms`
     */
    const run = (checks: number[], ms: number) => {
      const r = opened({ first: 60_000 }, 0, {}, false);
      r.engine.tick();
      r.w.pass(5000); // however long ago the last check before the start was
      r.engine.play();
      const from = r.w.clock.now;
      const at = (t: number, fn: () => void) => r.w.later(fn, from + t - r.w.clock.now);
      for (const t of checks) at(t, () => r.engine.tick());
      at(300, () => {
        r.page.hidden = true;
        r.engine.onHidden();
      });
      at(2000, () => (r.page.hidden = false));
      at(ms, () => r.engine.onPlayerState(PS.PLAYING));
      r.w.pass(ms);
      expect(r.last().retries).toEqual([]);
      return outcome(r.last());
    };
    const all = [250, 500, 750, 1000, 1250, 1500, 1750, 2000];
    const learned = { ms: 2100, pool: "cold", skipped: null };
    const not = { ms: 2100, pool: null, skipped: "hidden" };
    expect(run(all, 2100)).toMatchObject(learned);
    // none ran in the hidden page, and what YouTube had to tell was heard before the next one
    expect(run([250], 2100)).toMatchObject(not);
    // one did run first, and the one after it as well
    expect(run([250, 2001], 2100)).toMatchObject(not);
    expect(run([250, 2001, 2250], 2300)).toMatchObject({ ...not, ms: 2300 });
    // about once a second, as in a window that is not in sight (as measured)
    expect(run([250, 1000, 2000], 2100)).toMatchObject(not);
    expect(run([250, 501, 979, 1229, 1479, 1729, 1979], 2100)).toMatchObject(not);
    // up to 50 ms late is on time, also for the first one after the start, and up to PLAYING
    expect(run(all.map((t) => t + 50), 2100)).toMatchObject(learned);
    expect(run(all.map((t) => t + 51), 2100)).toMatchObject(not);
    expect(run(all.slice(0, -1), 2050)).toMatchObject({ ...learned, ms: 2050 });
    expect(run(all.slice(0, -1), 2051)).toMatchObject({ ...not, ms: 2051 });
  });

  it("a page that is busy for a while in sight: the start teaches, as ever", () => {
    const r = opened({ first: 1000 }, 0, {}, false);
    r.engine.tick();
    r.engine.play();
    r.w.pass(900);
    r.engine.tick();
    r.w.pass(200);
    expect(outcome(r.last())).toMatchObject({ kind: "cold", ms: 1000, pool: "cold", skipped: null });
  });

  it("an implausible time is named as such, and the reason that applies first is given", () => {
    const slow = opened({ first: 2600 });
    slow.engine.play();
    slow.w.pass(4000);
    expect(outcome(slow.last())).toMatchObject({ ms: 2600, end: "playing", pool: null, skipped: "implausible" });
    expect(slow.copied()).toMatchObject({ playingMs: 2600, notLearned: "implausible" });
    const both = opened({ again: 10 });
    both.engine.play();
    both.w.pass(300);
    both.hide();
    both.w.pass(300);
    both.show();
    both.w.pass(2000);
    expect(outcome(both.last())).toMatchObject({ ms: 10, skipped: "earlierLoad" });
    // all there before it, and the page hidden under it as well
    const three = opened({ again: 400 });
    three.engine.play();
    three.w.pass(300);
    three.engine.pause();
    three.w.pass(1500);
    three.engine.play();
    three.w.pass(100);
    three.page.hidden = true;
    three.engine.onHidden();
    three.w.pass(100);
    three.page.hidden = false;
    three.w.pass(1000);
    expect(outcome(three.last())).toMatchObject({ kind: "cold", ms: 400, skipped: "hidden" });
  });
});

describe("a start the browser had refused, which plays because the user taps YouTube's own button", () => {
  /** refused, as YouTube says 300 ms later; `tap` ms after its playVideo the user taps the red button, and it plays 80 ms later */
  const tapped = (r: Phone, give: () => void, tap = 700) => {
    r.player.refused = () => r.engine.onAutoplayBlocked();
    r.player.h.refuse = true;
    give();
    r.w.pass(tap);
    r.player.h.refuse = false;
    r.player.play();
    r.w.pass(2500);
    expect(r.player.state()).toBe(PS.PLAYING);
  };
  const heard = (r: Phone, pos = 0) => () =>
    r.engine.applyRemote(other(r.w, { videoId: r.player.id, playing: true, pos, at: r.w.clock.now + 1300, start: COLD }));

  it("before the engine tries again: its time is the user's, and teaches nothing; the next first start is planned and measured as ever", () => {
    for (const pos of [0, 33.7])
      for (const tap of [310, 700, 1100]) {
        const r = opened({}, pos);
        tapped(r, heard(r, pos), tap);
        expect(outcome(r.last()), `${pos} ${tap}`).toEqual({ kind: "cold", ms: tap + 80, shown: null, retries: [], end: "playing", pool: null, skipped: "refused" });
        expect(r.last().blocked).toBe(300);
        expect(r.copied()).toMatchObject({ playingMs: tap + 80, blockedMs: 300, pool: null, notLearned: "refused", retriesMs: [] });
        expect(r.v2()).toMatchObject({ samples: { cold: 0 }, leads: { cold: 1.3 } });
        next(r, pos);
        r.engine.play();
        expect(r.v2().last).toMatchObject({ kind: "cold", lead: 1.3 });
        r.w.pass(3000);
        expect(outcome(r.last())).toMatchObject({ ms: 1000, pool: "cold", skipped: null });
        expect(r.last().blocked).toBeNull();
      }
  });

  it("what this phone had learned stays, and our own Play is no different", () => {
    const r = taught();
    next(r);
    tapped(r, () => r.engine.play());
    expect(outcome(r.last())).toMatchObject({ kind: "cold", ms: 780, pool: null, skipped: "refused" });
    expect(r.v2()).toMatchObject({ samples: { cold: 1 }, leads: { cold: 1 } });
  });

  it("nor does a start of any other kind teach anything then: a resume, the seek window, a start from the end", () => {
    const r = taught({ says: 30, replay: 200 });
    r.engine.pause();
    r.w.pass(2000);
    r.engine.seekTo(100);
    r.w.pass(100);
    r.engine.play();
    r.w.pass(50);
    r.engine.onAutoplayBlocked();
    r.w.pass(3000);
    expect(outcome(r.last())).toMatchObject({ kind: "resume", ms: 250, pool: null, skipped: "refused" });
    expect(r.v2()).toMatchObject({ samples: { resume: 0, afterSeek: 0 }, window: { ms: 0, obs: [] } });

    r.player.end();
    r.w.pass(2000);
    r.engine.play();
    r.w.pass(10);
    r.engine.onAutoplayBlocked();
    r.w.pass(3000);
    expect(outcome(r.last())).toMatchObject({ kind: "cold", ms: 30, pool: null, skipped: "refused" });
    expect(r.last().settled).toBeNull();
    expect(r.v2()).toMatchObject({ samples: { cold: 1 }, leads: { cold: 1 }, replay: { lead: 0.8, samples: 0 } });
  });

  it("nor a start from the end that YouTube says is PLAYING before the browser refuses it, PAUSED told or not", () => {
    for (const told of [true, false]) {
      const r = taught({ says: 30, replay: 780 });
      r.player.end();
      r.w.pass(2000);
      r.engine.play();
      r.w.pass(33);
      expect(outcome(r.last())).toMatchObject({ ms: 30, pool: null, skipped: "unsettled" });
      if (told) r.player.pause();
      r.engine.onAutoplayBlocked();
      r.w.pass(667);
      if (told) r.player.play(); // the user taps YouTube's own button; else it plays 80 ms after that anyway
      r.w.pass(3000);
      expect(r.player.state()).toBe(PS.PLAYING);
      const rec = r.v2().starts[1];
      expect(outcome(rec), String(told)).toMatchObject({ kind: "cold", ms: 30, pool: null, skipped: told ? "unsettled" : "refused" });
      expect([rec.settled, rec.blocked], String(told)).toEqual([null, told ? null : 33]);
      expect(r.v2().replay, String(told)).toEqual({ lead: 0.8, samples: 0, held: 0 });
      expect(r.v2().samples.cold, String(told)).toBe(1);
    }
  });

  it("a hidden page is named first; a refusal YouTube tells of once the video plays is not this start's", () => {
    const both = opened();
    both.player.refused = () => both.engine.onAutoplayBlocked();
    both.player.h.refuse = true;
    heard(both)();
    both.w.pass(400);
    both.page.hidden = true;
    both.engine.onHidden();
    both.w.pass(200);
    both.page.hidden = false;
    both.player.h.refuse = false;
    both.player.play();
    both.w.pass(1000);
    expect(outcome(both.last())).toMatchObject({ ms: 680, end: "playing", skipped: "hidden" });
    expect(both.last().blocked).toBe(300);

    const late = opened();
    late.engine.play();
    late.w.pass(1100);
    late.engine.onAutoplayBlocked();
    late.w.pass(2000);
    expect(outcome(late.last())).toMatchObject({ ms: 1000, pool: "cold", skipped: null });
    expect(late.last().blocked).toBeNull();
  });

  it("only what is learned goes by it: the same commands with and without YouTube's word, tapped or not", () => {
    for (const pos of [0, 33.7])
      for (const tap of [null, 700]) {
        const run = (told: boolean) => {
          const r = opened({}, pos);
          if (told) r.player.refused = () => r.engine.onAutoplayBlocked();
          r.player.h.refuse = true;
          heard(r, pos)();
          if (tap !== null) {
            r.w.pass(tap);
            r.player.h.refuse = false;
            r.player.play();
          }
          r.w.pass(6000);
          return { r, log: [...r.player.log], sent: r.published.length, tap: r.engine.snapshot().needsTap };
        };
        const [told, not] = [run(true), run(false)];
        expect(told.log.length).toBeGreaterThan(1);
        expect({ log: told.log, sent: told.sent, tap: told.tap }, `${pos} ${tap}`).toEqual({ log: not.log, sent: not.sent, tap: not.tap });
        // without the word nobody could tell: the user's time is learned then
        expect(not.r.v2().samples.cold).toBe(tap === null ? 0 : 1);
        expect(told.r.v2().samples.cold).toBe(0);
      }
  });
});

describe("a start from the end of the video is learned apart from a first load", () => {
  /** the video comes to its end, and the user starts it again two seconds later; `ms` later */
  const again = (r: Phone, ms = 3000) => {
    r.player.end();
    r.w.pass(2000);
    expect(r.player.state()).toBe(PS.ENDED);
    r.engine.play();
    r.w.pass(ms);
  };

  it("planned with what such starts took, never with a first load, and it teaches nothing about one", () => {
    const r = taught({ says: 30, replay: 200 });
    for (const [lead, samples] of [
      [0.8, 1],
      [0.2, 2],
      [0.2, 3],
    ]) {
      again(r);
      expect(r.v2().last).toEqual({ by: "own", kind: "cold", seekTo: 0, miss: null, lead });
      expect(outcome(r.last())).toEqual({ kind: "cold", ms: 30, shown: null, retries: [], end: "playing", pool: "replay", skipped: null });
      expect(r.last().settled).toBeCloseTo(200, 6);
      expect(r.copied()).toMatchObject({ from: { state: "ENDED" }, leadMs: lead * 1000, playingMs: 30, settledMs: 200, pool: "replay", notLearned: null });
      expect(r.v2()).toMatchObject({ samples: { cold: 1 }, leads: { cold: 1 } });
      expect(r.v2().replay.lead).toBeCloseTo(0.2, 6);
      expect(r.v2().replay).toMatchObject({ samples, held: 0 });
      expect(r.debug.toJSON().v2!.replay).toEqual({ leadMs: 200, samples, held: 0 });
    }
    // and the next video's first start goes by first loads alone
    next(r);
    r.engine.play();
    expect(r.v2().last).toMatchObject({ kind: "cold", lead: 1 });
    r.w.pass(3000);
    expect(outcome(r.last())).toMatchObject({ ms: 1000, pool: "cold" });
    expect("settled" in r.last()).toBe(false);
    expect(JSON.stringify(r.copied())).not.toContain("settledMs");
    expect(r.v2()).toMatchObject({ samples: { cold: 2 }, leads: { cold: 1 }, replay: { samples: 3 } });
  });

  it("on a phone that has learned no first load, the next one is still tried with 1300 ms", () => {
    const r = opened({ first: 2600, says: 30, replay: 200 });
    r.engine.play();
    r.w.pass(5000);
    expect(r.last().skipped).toBe("implausible");
    again(r);
    expect(r.v2().last).toMatchObject({ lead: 0.8 });
    expect(r.v2()).toMatchObject({ samples: { cold: 0 }, leads: { cold: 1.3 }, replay: { samples: 1 } });
    next(r);
    r.engine.play();
    expect(r.v2().last).toMatchObject({ kind: "cold", lead: 1.3 });
  });

  it("its time is when it really plays, however soon YouTube says PLAYING", () => {
    for (const [says, replay] of [
      [30, 200],
      [20, 550],
      [45, 1200],
      [null, 60],
    ] as [number | null, number][]) {
      const r = taught({ says, replay });
      again(r, 4000);
      expect(r.last().ms).toBe(says ?? replay);
      expect(r.last().settled).toBeCloseTo(replay, 6);
      expect(r.last().pool).toBe("replay");
      expect(r.v2().replay.lead).toBeCloseTo(replay / 1000, 6);
    }
  });

  it("nor is it when YouTube says PLAYING for the second time, while the picture stands still", () => {
    const r = taught({ says: 30, replay: 1100 });
    r.player.end();
    r.w.pass(2000);
    r.engine.play();
    const says = r.player.currentTime.bind(r.player);
    r.player.currentTime = () => Math.max(0, says() - 0.5); // it moves half a second after that
    r.w.pass(1300);
    expect(r.player.state()).toBe(PS.PLAYING);
    expect(outcome(r.last())).toMatchObject({ pool: null, skipped: "unsettled" });
    r.w.pass(2000);
    expect(r.last().settled).toBeCloseTo(1600, 6);
    expect(r.last().pool).toBe("replay");
  });

  it("nothing is learned before it has played steadily, and nothing any more once something else came first", () => {
    const breaks: [string, (r: Phone) => void][] = [
      ["our pause", (r) => r.engine.pause()],
      ["our seek", (r) => r.engine.seekBy(10)],
      ["a short pause on YouTube's own controls", (r) => (r.player.pause(), r.w.pass(200), r.player.play())],
      ["a pause on YouTube's own controls", (r) => r.player.pause()],
      ["the page hidden for a moment, the video going on", (r) => ((r.page.hidden = true), r.engine.onHidden(), r.w.pass(100), (r.page.hidden = false))],
      ["the other phone's pause", (r) => r.engine.applyRemote(other(r.w, { videoId: r.player.id, pos: 1, at: r.w.clock.now + 900 }))],
      ["another video", (r) => r.engine.applyRemote(other(r.w, { videoId: OTHER, at: r.w.clock.now + 900 }))],
    ];
    for (const [what, act] of breaks) {
      const r = taught({ says: 30, replay: 200 });
      again(r, 600);
      const rec = () => r.v2().starts[1];
      expect(outcome(rec()), what).toEqual({ kind: "cold", ms: 30, shown: null, retries: [], end: "playing", pool: null, skipped: "unsettled" });
      expect(r.copied()).toMatchObject({ playingMs: 30, settledMs: null, pool: null, notLearned: "unsettled" });
      act(r);
      r.w.pass(4000);
      expect([rec().pool, rec().skipped, rec().settled], what).toEqual([null, "unsettled", null]);
      expect(r.v2().replay, what).toEqual({ lead: 0.8, samples: 0, held: 0 });
      expect(r.v2().samples.cold, what).toBe(1);
    }
    // left alone it is measured at the first check that finds it playing steadily
    const alone = taught({ says: 30, replay: 200 });
    again(alone, 1600);
    expect(alone.v2().replay.samples).toBe(1);
  });

  it("hidden under it, or given again on the way: those reasons as ever", () => {
    const hidden = taught({ replay: 400 });
    hidden.player.end();
    hidden.w.pass(2000);
    hidden.engine.play();
    hidden.w.pass(100);
    hidden.page.hidden = true;
    hidden.engine.onHidden();
    hidden.w.pass(100);
    hidden.page.hidden = false;
    hidden.w.pass(3000);
    expect(outcome(hidden.last())).toMatchObject({ ms: 400, skipped: "hidden", pool: null });
    const retried = taught({ replay: 1500 });
    again(retried, 6000);
    expect(retried.last().retries.length).toBeGreaterThan(0);
    expect(outcome(retried.last())).toMatchObject({ end: "retry", skipped: "retry", pool: null });
    for (const r of [hidden, retried]) {
      expect(r.last().settled).toBeNull();
      expect(r.v2().replay).toEqual({ lead: 0.8, samples: 0, held: 0 });
    }
  });

  it("a time no start can take is no sample; one far too slow start among the first two is kept, and does not plan the next", () => {
    const never = taught({ says: 30, replay: 2600 });
    again(never, 6000);
    expect(never.last().settled).toBeCloseTo(2600, 6);
    expect(outcome(never.last())).toMatchObject({ pool: null, skipped: "implausible" });
    expect(never.v2().replay).toEqual({ lead: 0.8, samples: 0, held: 0 });

    const r = taught({ says: 30, replay: 1600 });
    again(r, 4000);
    expect(r.last().pool).toBe("replay");
    expect(r.v2().replay).toEqual({ lead: 0.8, samples: 1, held: 1 });
    expect(r.debug.toJSON().v2!.replay).toEqual({ leadMs: 800, samples: 1, held: 1 });
    r.player.h.replay = 200;
    again(r);
    expect(r.v2().replay.lead).toBeCloseTo(0.2, 6);
    expect(r.v2().replay).toMatchObject({ samples: 2, held: 1 });
    // three times that slow is how this phone is; as slow as its beginning takes to load again is not far too slow
    const slow = taught({ says: 30, replay: 1600 });
    for (const lead of [0.8, 0.8, 1.6]) {
      again(slow, 4000);
      expect(slow.v2().replay.lead).toBeCloseTo(lead, 6);
    }
    const reload = taught({ says: 30, replay: 1240 });
    again(reload, 4000);
    expect(reload.v2().replay.lead).toBeCloseTo(1.24, 6);
  });

  it("a video just cued has not ended, though YouTube still answers for the one before, which has: planned as a first load, and nothing is learned", () => {
    for (const known of [true, false]) {
      const r = opened({ first: known ? 1000 : 2600, says: 30, replay: 200, stale: 260 });
      r.engine.play();
      r.w.pass(5000);
      again(r);
      again(r);
      const learned = () => ({ cold: r.v2().samples.cold, replay: r.v2().replay.samples });
      expect(learned()).toEqual({ cold: known ? 1 : 0, replay: 2 });
      expect(r.v2().replay.lead).toBeCloseTo(0.2, 6);
      r.player.h.first = 1000;
      r.player.end();
      r.w.pass(2000);
      r.engine.applyRemote(other(r.w, { videoId: OTHER }));
      r.w.pass(100);
      expect([r.player.videoId(), r.player.state()]).toEqual([OTHER, PS.ENDED]);
      const n = r.v2().starts.length;
      r.engine.play();
      const lead = known ? 1 : 0.8; // as such a start was planned before replays had a pool of their own
      expect(r.v2().last).toEqual({ by: "own", kind: "cold", seekTo: 0, miss: null, lead });
      expect(r.published.at(-1)!.start).toEqual({ ver: SYNC_V2.version, kind: "cold", lead: lead * 1000, learned: known });
      expect(r.v2().replay.lead).toBeCloseTo(0.2, 6);
      // YouTube starts the old video, says PLAYING of that, and loses the play: the tick gives it again
      r.w.pass(9000);
      const since = r.player.log.slice(r.player.log.lastIndexOf("load:0.00:cue") + 1).map((c) => c.split(":")[0]);
      expect([r.player.state(), since.slice(0, 4)]).toEqual([PS.PLAYING, ["seek", "play", "seek", "play"]]);
      const rec = r.v2().starts[n];
      expect(outcome(rec)).toEqual({ kind: "cold", ms: 30, shown: null, retries: [], end: "playing", pool: null, skipped: "oldVideo" });
      expect("settled" in rec).toBe(false);
      expect(r.v2().starts).toHaveLength(n + 1);
      expect(learned()).toEqual({ cold: known ? 1 : 0, replay: 2 });
      // it has played now: the next end is its own
      again(r);
      expect(r.v2().last!.lead).toBeCloseTo(0.2, 6);
      expect(r.published.at(-1)!.start).toMatchObject({ learned: true, replay: true });
      expect(learned()).toEqual({ cold: known ? 1 : 0, replay: 3 });
    }
  });

  it("a clock read a little apart from the player's never makes a plan of less than nothing", () => {
    const r = taught({ says: null, replay: 20 });
    r.player.end();
    r.w.pass(2000);
    r.engine.play();
    const real = r.player.currentTime.bind(r.player);
    r.player.currentTime = () => real() + 0.07;
    r.w.pass(3000);
    r.player.currentTime = real;
    expect(r.last().settled).toBeCloseTo(-50, 6);
    expect(r.last().pool).toBe("replay");
    expect(r.v2().replay).toEqual({ lead: 0, samples: 1, held: 0 });
    again(r);
    expect(r.published.at(-1)!.start).toEqual({ ver: SYNC_V2.version, kind: "cold", lead: 0, learned: true, replay: true });
  });
});

describe("what the two phones tell each other of a start from the end of the video", () => {
  const NOTE = (n: Partial<StartNote>): StartNote => ({ ver: SYNC_V2.version, kind: "cold", lead: 1300, learned: false, ...n });
  /** the other phone starts the room again from its beginning, `lead` ms ahead; 80 ms on the way */
  const plays = (r: Phone, start: StartNote, extra: Partial<StartNote> = {}) => {
    r.engine.applyRemote(other(r.w, { videoId: r.player.id, playing: true, at: r.w.clock.now - 80 + start.lead, start: { ...start, ...extra } }));
    return r.last();
  };
  const ended = (r: Phone) => {
    r.player.end();
    r.w.pass(2000);
    return r;
  };

  it("the sender says that its player stood at the end, and only then", () => {
    const r = taught({ says: 30, replay: 200 });
    expect(r.published.at(-1)!.start).toEqual({ ver: SYNC_V2.version, kind: "cold", lead: 1300, learned: false });
    ended(r).engine.play();
    expect(r.published.at(-1)!.start).toEqual({ ver: SYNC_V2.version, kind: "cold", lead: 800, learned: false, replay: true });
    r.w.pass(3000);
    ended(r).engine.play();
    expect(r.published.at(-1)!.start).toEqual({ ver: SYNC_V2.version, kind: "cold", lead: 200, learned: true, replay: true });
    r.w.pass(3000);
    r.engine.pause();
    r.w.pass(1000);
    r.engine.play();
    expect(r.published.at(-1)!.start).toEqual({ ver: SYNC_V2.version, kind: "resume", lead: 250, learned: false });
  });

  it("both at the end: the sender's latency until both have learned theirs, as for any start both make with a seek", () => {
    const [mine, theirs] = [{ replay: 200, says: 30 }, NOTE({ lead: 400, replay: true })];
    const r = ended(taught(mine)); // knows first loads, and no replay yet
    expect(plays(r, { ...theirs, learned: true })).toMatchObject({ kind: "cold", lead: 0.4, sender: { kind: "cold", lead: 400, learned: true, replay: true } });
    expect(r.player.log.at(-2)).toBe("seek:0.08"); // where the room is 0.4 s from now
    expect(r.copied().sender).toEqual({ kind: "cold", leadMs: 400, learned: true, replay: true });
    r.w.pass(3000);
    expect(r.v2().replay).toMatchObject({ samples: 1 });
    expect(plays(ended(r), theirs).lead).toBe(0.4); // the sender has not learned its own
    r.w.pass(3000);
    expect(plays(ended(r), { ...theirs, learned: true }).lead).toBeCloseTo(0.2, 6);
    r.w.pass(3000);
    // one that joins once the sender plays goes by its own, learned by the sender or not
    expect(plays(ended(r), theirs, { began: r.w.clock.now }).lead).toBeCloseTo(0.2, 6);
    const joins = ended(taught(mine));
    expect(plays(joins, theirs, { began: joins.w.clock.now }).lead).toBe(0.4);
  });

  it("a first load here and a start from the end there, or the other way round: each phone goes by its own", () => {
    for (const learned of [true, false])
      for (const began of [false, true]) {
        const at = (r: Phone) => (began ? { began: r.w.clock.now } : {});
        // here a page that was just opened: its first load is not planned with the 200 ms of a replay
        const fresh = opened();
        expect(plays(fresh, NOTE({ lead: 200, learned, replay: true }), at(fresh))).toMatchObject({ st: PS.CUED, lead: 1.3 });
        const known = taught();
        next(known);
        expect(plays(known, NOTE({ lead: 200, learned, replay: true }), at(known))).toMatchObject({ st: PS.CUED, lead: 1 });
        // there one: a replay here is not planned with the 1300 ms of a first load
        const here = ended(taught({ says: 30, replay: 200 }));
        const rec = plays(here, NOTE({ lead: 1300, learned }), at(here));
        expect(rec).toMatchObject({ st: PS.ENDED, lead: 0.8, sender: { lead: 1300 } });
        expect("replay" in rec.sender!).toBe(false);
        expect("replay" in here.copied().sender!).toBe(false);
      }
  });

  it("a play that comes just after its video was cued finds YouTube at the end of the one before: a first load, as the sender's", () => {
    for (const [learned, lead] of [
      [true, 1],
      [false, 1.3],
    ] as const) {
      const r = taught({ says: 30, replay: 200, stale: 260 });
      ended(r).engine.play();
      r.w.pass(3000);
      ended(r).engine.applyRemote(other(r.w, { videoId: OTHER }));
      r.w.pass(100);
      expect(plays(r, NOTE({ learned }))).toMatchObject({ st: PS.ENDED, kind: "cold", lead });
      r.w.pass(6000);
      expect(r.player.state()).toBe(PS.PLAYING);
      expect(r.v2()).toMatchObject({ samples: { cold: 1 }, leads: { cold: 1 }, replay: { samples: 1 } });
      expect(outcome(r.last())).toMatchObject({ ms: 30, pool: null, skipped: "oldVideo" });
    }
  });

  it("only a cold start's plain yes counts", () => {
    for (const bad of [{ replay: 1 }, { replay: "true" }, { replay: false }, { replay: null }]) {
      const r = ended(taught({ says: 30, replay: 200 }));
      expect(plays(r, { ...NOTE({ lead: 400, learned: true }), ...bad } as unknown as StartNote), JSON.stringify(bad)).toMatchObject({ lead: 0.8 });
    }
    const paused = taught();
    paused.engine.pause();
    paused.w.pass(2000);
    const pos = paused.engine.shared!.pos;
    paused.engine.applyRemote(other(paused.w, { playing: true, pos, at: paused.w.clock.now + 170, start: NOTE({ kind: "resume", lead: 250, replay: true }) }));
    expect(paused.last()).toMatchObject({ kind: "resume", lead: 0.25, sender: { kind: "resume", lead: 250, learned: false } });
    expect("replay" in paused.last().sender!).toBe(false);
  });
});

describe("two phones watch to the end, start again from there, and go on to another video", () => {
  /** two pages of the same build, 80 ms apart */
  function pair(a: Partial<Habits>, b: Partial<Habits>) {
    const w = world();
    const at: Record<string, SyncEngine> = {};
    let n = 0;
    const send = (to: string) => (s: PlaybackState) => {
      const copy = JSON.parse(JSON.stringify(s)) as PlaybackState;
      w.later(() => at[to].applyRemote(copy), 80);
    };
    const page = (name: string, to: string, slot: string, habits: Partial<Habits>) =>
      phone(w, { says: 30, ...habits }, { device: name, slot, newId: () => `${name}-${++n}`, publish: send(to), announce: send(to) });
    const one = page("dev-1", "dev-2", "yigit", a);
    w.pass(110); // their checks run at different moments
    const two = page("dev-2", "dev-1", "zumra", b);
    at["dev-1"] = one.engine;
    at["dev-2"] = two.engine;
    const both = [one, two];
    const s = other(w, { device: "" });
    for (const x of both) {
      x.engine.applyRemote({ ...s }, "db");
      x.engine.attach(x.player);
    }
    w.pass(3000);
    return { w, both };
  }
  type Pair = ReturnType<typeof pair>;
  /** one of them presses Play; how often a player that plays was moved in the next six seconds */
  const moved = (r: Pair, who: number) => {
    const from = r.both.map((x) => x.player.log.length);
    r.both[who].engine.play();
    r.w.pass(6000);
    expect(r.both.map((x) => x.player.state())).toEqual([PS.PLAYING, PS.PLAYING]);
    // a start from the end or of a new video goes with one seek at most: every further one moves a player that plays
    return r.both.map((x, i) => Math.max(0, x.player.log.slice(from[i]).filter((c) => c.startsWith("seek:")).length - 1));
  };
  const end = (r: Pair) => {
    for (const x of r.both) x.player.end();
    r.w.pass(2000);
    expect(r.both.map((x) => x.player.state())).toEqual([PS.ENDED, PS.ENDED]);
  };

  it("where one takes much longer, a phone is moved once, and both have been measured by then: the next time nobody is", () => {
    for (const who of [0, 1]) {
      const r = pair({ first: 1500, replay: 200 }, { first: 1500, replay: 550 });
      expect(moved(r, who)).toEqual([0, 0]);
      for (let i = 1; i <= 3; i++) {
        end(r);
        expect(moved(r, who).reduce((a, b) => a + b), `${who} ${i}`).toBe(i === 1 ? 1 : 0);
        for (const [k, x] of r.both.entries()) {
          expect(x.v2().replay.samples, `${who} ${i} ${k}`).toBe(i);
          expect(x.v2().replay.lead, `${who} ${i} ${k}`).toBeCloseTo([0.2, 0.55][k], 6);
          expect(x.engine.snapshot().corrections).toBe(0);
        }
      }
    }
  });

  it("nobody is moved, neither as it starts again nor on the next video, whichever phone starts it", () => {
    for (const [first, replay] of [
      [[1500, 1700], 200],
      [[1500, 1700], 550],
      [[1700, 1500], 1200],
      [[1250, 1350], 200],
    ] as [[number, number], number][]) {
      const what = `${first} ${replay}`;
      const r = pair({ first: first[0], replay }, { first: first[1], replay });
      expect(moved(r, 0), what).toEqual([0, 0]);
      for (let i = 0; i < 4; i++) {
        end(r);
        expect(moved(r, i % 2), `${what}, again ${i + 1}`).toEqual([0, 0]);
        if (i === 1) {
          // the next video, whose first start took part in none of that
          r.both[0].engine.load(OTHER);
          r.w.pass(3000);
          expect(moved(r, 1), `${what}, next`).toEqual([0, 0]);
        }
      }
      for (const [k, x] of r.both.entries()) {
        const v = x.v2();
        expect(v.samples.cold, what).toBe(2);
        expect(v.leads.cold).toBeCloseTo(first[k] / 1000, 6);
        expect(v.replay.samples).toBe(4);
        expect(v.replay.lead).toBeCloseTo(replay / 1000, 6);
        expect([x.engine.snapshot().corrections, v.aligns]).toEqual([0, 0]);
      }
    }
  });
});

describe("what is read on the way", () => {
  it("at playVideo, before the start's own seek; at every check; as it plays: when, what is loaded, how late the check ran", () => {
    const r = opened({ first: 1100 }, 33.7);
    r.w.pass(100); // the checks fall 150 ms after the Play, then every 250 ms
    const seek = r.player.seek.bind(r.player);
    r.player.seek = (t) => {
      seek(t);
      r.player.share = 0.02; // what the seek itself makes it say
    };
    r.engine.play();
    r.w.pass(300);
    r.player.share = 0.041666;
    r.w.pass(2000);
    expect(r.last().readings).toEqual([
      { ms: 0, loaded: 0, tickDelay: null },
      { ms: 150, loaded: 0.02, tickDelay: 0 },
      { ms: 400, loaded: 0.041666, tickDelay: 0 },
      { ms: 650, loaded: 0.041666, tickDelay: 0 },
      { ms: 900, loaded: 0.041666, tickDelay: 0 },
      { ms: 1100, loaded: 0.041666, tickDelay: null },
    ]);
    expect(r.copied().progress).toEqual([
      { atMs: 0, loadedFraction: 0, tickDelayMs: null },
      { atMs: 150, loadedFraction: 0.02, tickDelayMs: 0 },
      { atMs: 400, loadedFraction: 0.04167, tickDelayMs: 0 },
      { atMs: 650, loadedFraction: 0.04167, tickDelayMs: 0 },
      { atMs: 900, loadedFraction: 0.04167, tickDelayMs: 0 },
      { atMs: 1100, loadedFraction: 0.04167, tickDelayMs: null },
    ]);
  });

  it("past a further try, from a play that comes just after the video was cued, and from the page's return on as well", () => {
    const read = (r: Phone) => r.last().readings.map((x) => [x.ms, x.tickDelay]);
    const again = opened({ first: 1900 }, 33.7);
    again.engine.play();
    again.w.pass(4000);
    expect(again.last().retries).toEqual([1250]);
    // all counted from the first playVideo
    expect(read(again)).toEqual([[0, null], ...[250, 500, 750, 1000, 1250, 1500, 1750].map((ms) => [ms, 0]), [1900, null]]);

    // the engine leaves a video it has just cued alone until it shows the room's state: it reads all the same
    const soon = opened({ first: 1100 });
    soon.engine.applyRemote(other(soon.w, { videoId: OTHER }));
    soon.w.pass(100);
    soon.engine.applyRemote(other(soon.w, { videoId: OTHER, playing: true, at: soon.w.clock.now + 1200, start: COLD }));
    soon.w.pass(3000);
    expect(read(soon)).toEqual([[0, null], [150, 0], [400, 0], [650, 0], [900, 0], [1100, null]]);

    // hidden from 500 to 1100 ms, the load going on; the page then applies the room once more
    const back = opened({ first: 2000 });
    back.engine.play();
    back.w.pass(500);
    back.page.hidden = true;
    back.engine.onHidden();
    back.w.pass(600);
    back.page.hidden = false;
    back.engine.resync();
    back.w.pass(3000);
    expect(read(back)).toEqual([[0, null], [250, 0], [500, 0], [1250, null], [1500, 0], [1750, 0], [2000, null]]);
  });

  it("a phone's clock has fractions of a ms: the copy has tenths", () => {
    const w = world();
    const r = { w, ...phone(w, { first: 1900 }, { mono: () => (w.clock.now - EPOCH) * 1.0001234 + 10_000 }) };
    r.engine.applyRemote(other(w, { pos: 33.7 }), "db");
    r.engine.attach(r.player);
    w.pass(3000);
    r.engine.play();
    w.pass(4000);
    const c = r.copied();
    expect(c.retriesMs).toEqual([1250.2]);
    expect(c.playingMs).toBe(1900.2);
    expect(c.progress.map((x) => x.atMs)).toEqual([0, 250, 500.1, 750.1, 1000.1, 1250.2, 1500.2, 1750.2, 1900.2]);
  });

  it("a player that gives no number: null, never 0; one that has no such call as well", () => {
    for (const none of [true, false]) {
      const r = opened();
      if (none) (r.player as Partial<Tube>).loadedFraction = undefined;
      else r.player.share = null;
      r.engine.play();
      r.w.pass(3000);
      expect(r.last().readings.length).toBe(5);
      for (const x of r.copied().progress) expect(x.loadedFraction).toBeNull();
      expect(outcome(r.last())).toMatchObject({ ms: 1000, pool: "cold" });
    }
  });

  it("after a cue, null until YouTube says CUED (it still answers for the video before), then its own number", () => {
    for (const says of [PS.CUED, PS.PLAYING]) {
      const r = opened({ first: 5000 });
      r.engine.applyRemote(other(r.w, { videoId: OTHER }));
      r.player.share = 0.9; // of the video before
      r.engine.play();
      r.w.pass(500);
      expect(r.last().readings.map((x) => [x.ms, x.loaded])).toEqual([
        [0, null],
        [250, null],
        [500, null],
      ]);
      r.player.share = 0.1;
      r.engine.onPlayerState(says);
      r.w.pass(250);
      expect(r.last().readings.at(-1)).toMatchObject({ ms: says === PS.CUED ? 750 : 500, loaded: 0.1 });
    }
  });

  it("a video that is to play at once, and a start of it in the same moment (the page came back): null, then the new one's number", () => {
    const r = opened({}, 33.7);
    r.engine.play();
    r.w.pass(3000);
    r.engine.pause();
    r.w.pass(1000);
    expect(r.player.loadedFraction()).toBeGreaterThan(0);
    r.engine.applyRemote(other(r.w, { videoId: OTHER, playing: true, start: COLD }), "db");
    r.engine.resync();
    r.w.pass(3000);
    // it was no resume, whatever the video before said
    expect(outcome(r.last())).toMatchObject({ kind: "cold", ms: 1000, pool: "cold", skipped: null });
    expect(r.copied()).toMatchObject({ from: { state: "UNSTARTED", t: null } });
    const shares = r.last().readings.map((x) => x.loaded);
    expect(shares.length).toBeGreaterThan(4);
    expect(shares.slice(0, -1)).toEqual([null, ...shares.slice(1, -1).map(() => 0)]);
    expect(shares.at(-1)).toBeGreaterThan(0);
  });

  it("how much later than planned a check ran: as counted from the check before (Safari counts so); unknown where it comes sooner than that (Chromium)", () => {
    const r = opened({ first: 60_000 }, 0, {}, false);
    const at = (ms: number) => {
      r.w.pass(ms);
      r.engine.tick();
    };
    at(10);
    at(250);
    r.engine.play();
    at(250); // on time
    at(380); // 130 late
    at(250); // counted from that one: on time
    at(251.4);
    at(410); // 160 late, and the next one keeps the first rhythm (Chromium): nobody can tell from here
    at(90);
    at(250);
    at(248.5); // clocks are read to the millisecond
    at(300);
    at(200); // the same with a small one: null, not 0
    at(247);
    expect(r.copied().progress.slice(1).map((x) => x.tickDelayMs)).toEqual([0, 130, 0, 1.4, 160, null, 0, 0, 50, null, null]);
  });

  it("no number for the first check of a page, nor for the first one after it was hidden, whose timers rest; and none is read behind a hidden page", () => {
    const first = opened({ first: 60_000 }, 0, {}, false);
    first.engine.play();
    first.w.pass(250);
    first.engine.tick();
    first.w.pass(300);
    first.engine.tick();
    expect(first.last().readings.map((x) => x.tickDelay)).toEqual([null, null, 50]);

    first.page.hidden = true;
    first.engine.onHidden();
    for (let i = 0; i < 3; i++) {
      first.w.pass(1000);
      first.engine.tick();
    }
    first.page.hidden = false;
    first.w.pass(1000);
    first.engine.tick();
    first.w.pass(250);
    first.engine.tick();
    expect(first.last().readings.map((x) => [x.ms, x.tickDelay])).toEqual([
      [0, null],
      [250, null],
      [550, 50],
      [4550, null],
      [4800, 0],
    ]);
    // hidden and back between two checks: they may have rested as well
    first.engine.onHidden();
    first.w.pass(250);
    first.engine.tick();
    expect(first.last().readings.at(-1)).toMatchObject({ ms: 5050, tickDelay: null });
  });

  it("a start that never comes up is read for ten seconds, and as it plays after all; one that played is over", () => {
    const r = opened({ first: 15_000 });
    r.engine.play();
    r.w.pass(14_000);
    expect(r.last().readings.length).toBe(41);
    expect(r.last().readings.at(-1)!.ms).toBe(10_000);
    r.w.pass(3000);
    expect(r.last().readings.length).toBe(42);
    expect(r.last().readings.at(-1)).toMatchObject({ ms: 15_000, tickDelay: null });
    r.w.pass(3000);
    expect(r.last().readings.length).toBe(42);
  });

  it("a copy stays as it was made, whatever is read later", () => {
    const r = opened({ first: 1900 }, 33.7);
    r.engine.play();
    r.w.pass(600);
    const info = r.last();
    const n = info.readings.length;
    r.w.pass(3000);
    expect([info.retries, info.readings.length]).toEqual([[], n]);
    info.readings[0].ms = -1;
    info.retries.push(-1);
    expect(r.last()).toMatchObject({ retries: [1250], readings: expect.arrayContaining([{ ms: 0, loaded: 0, tickDelay: null }]) });
  });

  it("nothing goes by the readings: the same commands and room states with a share that moves, one that does not and none", () => {
    const session = (share: (n: number) => number | null | undefined) => {
      const r = opened({ first: 1900 }, 33.7);
      let n = 0;
      const own = r.player.loadedFraction.bind(r.player);
      r.player.loadedFraction = () => share(n++) ?? own();
      // told as the start finds it: nothing is loaded yet
      r.player.share = 0;
      r.engine.play();
      r.player.share = undefined;
      r.w.pass(5000);
      r.engine.pause();
      r.w.pass(1500);
      r.engine.play();
      r.w.pass(3000);
      r.engine.seekTo(80);
      r.w.pass(3000);
      const { cmds, published } = { cmds: r.player.log, published: r.published };
      return { cmds, published, leads: r.v2().leads, samples: r.v2().samples };
    };
    const plain = session(() => undefined);
    expect(session((n) => (n ? (n % 7) / 7 : 0))).toEqual(plain);
    expect(session((n) => (n % 3 ? 0 : undefined))).toEqual(plain);
  });

  it("what a start finds loaded, or begun, decides what is learned from it and nothing else: it is placed and planned as ever", () => {
    /** our Play now: the commands, and how far ahead of it (ms) the room is to start */
    const play = (r: Phone) => {
      r.player.log.length = 0;
      r.engine.play();
      return [...r.player.log, r.published.at(-1)!.at - r.w.clock.now];
    };
    for (const share of [undefined, 0, 0.09, 1, null]) {
      const says = String(share);
      const cued = opened({}, 33.7);
      cued.player.share = share;
      expect(play(cued), says).toEqual(["seek:33.70", "play", 1300]);
      const beginning = opened();
      beginning.player.share = share;
      expect(play(beginning), says).toEqual(["play", 1300]);

      const cut = opened({}, 33.7);
      cut.engine.play();
      cut.w.pass(500);
      cut.engine.pause();
      cut.w.pass(2000);
      expect(cut.player.state()).toBe(PS.UNSTARTED);
      cut.player.share = share;
      expect(play(cut), says).toEqual(["seek:33.70", "play", 800]);

      // begun and cut short by YouTube's own button: nothing of ours told it to play, so it is planned as a first start
      const theirs = opened();
      theirs.player.play();
      theirs.w.pass(100);
      theirs.player.pause();
      theirs.w.pass(2000);
      expect(theirs.player.state()).toBe(PS.UNSTARTED);
      theirs.player.share = share;
      expect(play(theirs), says).toEqual(["seek:0.00", "play", 1300]);

      const heard = opened({}, 33.7);
      heard.player.share = share;
      heard.engine.applyRemote(other(heard.w, { pos: 33.7, playing: true, at: heard.w.clock.now + 1250, start: COLD }));
      expect(heard.player.log, says).toEqual(["seek:33.75", "play"]);
    }
  });
});

describe("only in ?debug=1&sync=v2", () => {
  const FIELDS = ["retriesMs", "notLearned", "progress", "loadedFraction", "tickDelayMs"];

  it("the default start asks the player for nothing new and copies none of the fields; v2 does both", () => {
    const run = (engineOptions: Partial<EngineOptions>) => {
      const r = opened({ first: 1900 }, 33.7, engineOptions);
      r.engine.play();
      r.w.pass(5000);
      r.hide();
      r.w.pass(1000);
      r.show();
      r.w.pass(3000);
      return { asked: r.player.asked, json: JSON.stringify(r.debug.toJSON()), info: r.engine.debugInfo() };
    };
    for (const options of [{ syncV2: false }, { syncV2: false, startComp: false }]) {
      const def = run(options);
      expect(def.asked).toBe(0);
      expect("v2" in def.info).toBe(false);
      for (const f of FIELDS) expect(def.json).not.toContain(f);
    }
    const v2 = run({});
    expect(v2.asked).toBeGreaterThan(5);
    for (const f of FIELDS) expect(v2.json).toContain(f);
  });

  it("the page's check runs every 250 ms, as it always did", () => {
    expect(TICK_MS).toBe(250);
  });
});

describe("YouTube's getVideoLoadedFraction()", () => {
  it("its number as it is; null where it gives none, has no such call or is gone", () => {
    const says = (player: object) => createYouTubeAdapter(player as YTPlayer, VID).loadedFraction!();
    expect([0, 0.25, 1].map((x) => says({ getVideoLoadedFraction: () => x }))).toEqual([0, 0.25, 1]);
    expect(says({})).toBeNull();
    for (const x of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY, "0.5"]) expect(says({ getVideoLoadedFraction: () => x })).toBeNull();
    expect(
      says({
        getVideoLoadedFraction: () => {
          throw new Error("gone");
        },
      }),
    ).toBeNull();
  });
});
