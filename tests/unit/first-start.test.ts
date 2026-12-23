import { describe, expect, it } from "vitest";
import { DebugLog } from "../../src/lib/debug/measure";
import {
  PS,
  SYNC_V2,
  StartEstimate,
  SyncEngine,
  TUNING,
  planStart,
  type CallReason,
  type EngineOptions,
  type PlaybackState,
  type PlayerAdapter,
  type StartNote,
  type TraceEvent,
} from "../../src/lib/sync/engine";

/**
 * ?debug=1&sync=v2, revision 4: R6 (the first start without a needless seek), R7 (one extremely
 * slow resume does not plan the next) and R8 (why each command was given, onAutoplayBlocked).
 */

const VID = "dQw4w9WgXcQ";
const OTHER = "9bZkp7q19f0";
const EPOCH = 1_700_000_000_000;

/** one clock for every phone in it */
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
  /** any later start (ms) */
  start: number;
  /** a seek while playing (ms) */
  reseek: number;
  /** the browser refuses a start: YouTube says so, does not say so, or (never seen) stays BUFFERING for good */
  refuse: "event" | "silent" | "stuck" | null;
  /** where the first load comes up, whatever was asked for (a signed-in account's last place) */
  comesUpAt: number | null;
  /** how long after a cue the page still reads the state and the time before it (ms) */
  stale: number;
  /** the page is told of PLAYING this much later than it can read it (ms) */
  tellsLate: number;
  /** YouTube gives no time until the video plays, and the adapter answers 0 */
  noTime: boolean;
  /** a seek during the first load (or before it) shows BUFFERING, not UNSTARTED: never seen, but nobody knows it of a phone */
  seekBuffers: boolean;
}

/**
 * YouTube's player with the states the real one was measured to report (on a computer) while a cued
 * video loads for the first time: BUFFERING until it plays after a plain playVideo at the beginning;
 * UNSTARTED after a seek or from a cue further on; UNSTARTED again when the browser refuses it.
 */
class Tube implements PlayerAdapter {
  id: string | null = VID;
  log: string[] = [];
  /** positions the picture jumped to while it played */
  jumps: number[] = [];
  /** where and when the picture first moved */
  began: { t: number; at: number } | null = null;
  tell: (st: number) => void = () => {};
  blocked: () => void = () => {};
  private st: number = PS.CUED;
  private base = 0;
  private since = 0;
  private fresh = true;
  /** a new command ends what the last one had started */
  private run = 0;
  private loading = false;
  private old: { st: number; t: number; until: number } | null = null;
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
  private set(st: number, late = 0) {
    if (st === this.st) return;
    this.base = this.real();
    this.since = this.now();
    this.st = st;
    if (late) this.w.later(() => this.tell(st), late);
    else this.tell(st);
  }
  /** the first load of a cued video */
  private open(plain: boolean) {
    this.run++;
    this.loading = true;
    this.old = null;
    this.set(PS.UNSTARTED);
    this.set(PS.BUFFERING);
    if (this.h.refuse === "stuck") return;
    if (!plain && !this.h.seekBuffers) this.set(PS.UNSTARTED);
    if (this.h.refuse) {
      this.after(300, () => {
        this.loading = false;
        this.set(PS.UNSTARTED);
        if (this.h.refuse === "event") this.blocked();
      });
      return;
    }
    if (plain && this.base > 0) this.after(200, () => this.set(PS.UNSTARTED));
    this.after(this.h.first, () => {
      this.loading = this.fresh = false;
      if (this.h.comesUpAt !== null) this.base = this.h.comesUpAt;
      this.began ??= { t: this.base, at: this.now() };
      this.set(PS.PLAYING, this.h.tellsLate);
    });
  }
  ready() {
    return true;
  }
  loadVideo(id: string, start: number, autoplay: boolean) {
    this.log.push(`load:${start.toFixed(2)}:${autoplay ? "auto" : "cue"}`);
    this.old = { st: this.state(), t: this.currentTime(), until: this.now() + this.h.stale };
    this.run++;
    this.loading = false;
    this.fresh = true;
    this.began = null;
    this.id = id;
    this.base = start;
    this.st = PS.CUED;
    if (autoplay) this.open(true);
  }
  play() {
    this.log.push("play");
    if (this.loading || this.st === PS.PLAYING || this.st === PS.BUFFERING) return;
    if (this.fresh) return this.open(true);
    this.run++;
    this.set(PS.BUFFERING);
    this.after(this.h.start, () => this.set(PS.PLAYING));
  }
  pause() {
    this.log.push("pause");
    this.run++;
    if (this.loading) {
      this.loading = false;
      this.set(PS.UNSTARTED);
    } else if (this.st === PS.PLAYING || this.st === PS.BUFFERING) this.set(PS.PAUSED);
  }
  seek(t: number) {
    this.log.push(`seek:${t.toFixed(2)}`);
    this.move(t);
  }
  /** it shows another place while it still loads, on its own */
  turnsUp(t: number) {
    this.base = t;
  }
  /** the user drags YouTube's own bar, or the page's seekTo */
  move(t: number) {
    if (this.fresh) {
      this.base = t;
      return this.open(false);
    }
    if (this.st !== PS.PLAYING && this.st !== PS.BUFFERING) {
      this.base = t;
      return;
    }
    if (this.st === PS.PLAYING) this.jumps.push(t - this.real());
    this.run++;
    this.set(PS.BUFFERING);
    this.base = t;
    this.after(this.h.reseek, () => this.set(PS.PLAYING));
  }
  currentTime() {
    if (this.h.noTime && this.fresh) return 0;
    return this.old && this.now() < this.old.until ? this.old.t : this.real();
  }
  timeKnown() {
    return !(this.h.noTime && this.fresh);
  }
  duration() {
    return 600;
  }
  state() {
    return this.old && this.now() < this.old.until ? this.old.st : this.st;
  }
  videoId() {
    return this.id;
  }
}

interface PhoneOptions {
  engine?: Partial<EngineOptions>;
  habits?: Partial<Habits>;
  device?: string;
  slot?: string;
  /** when this phone's 250 ms ticks fall (ms) */
  phase?: number;
}

/** a phone in ?debug=1&sync=v2 (unless `engine` says otherwise), as the page builds it: a new player, no video cued by the engine yet */
function phone(w: World, o: PhoneOptions = {}) {
  const player = new Tube(w, { first: 1300, start: 250, reseek: 300, refuse: null, comesUpAt: null, stale: 0, tellsLate: 0, noTime: false, seekBuffers: false, ...o.habits });
  const published: PlaybackState[] = [];
  const announced: PlaybackState[] = [];
  const events: TraceEvent[] = [];
  const page = { hidden: false };
  const wire: { state: (s: PlaybackState) => void } = { state: () => {} };
  const device = o.device ?? "dev-a";
  let n = 0;
  const now = () => w.clock.now;
  const mono = () => w.clock.now - EPOCH + 10_000;
  let probe: () => ReturnType<SyncEngine["debugInfo"]> | null = () => null;
  const debug = new DebugLog({
    device,
    slot: o.slot ?? "yigit",
    newId: () => `${device}-p${++n}`,
    send: () => {},
    mono,
    wall: now,
    srv: now,
    probe: () => probe(),
    tab: "taba",
    build: "abc1234",
  });
  const engine = new SyncEngine({
    device,
    slot: o.slot ?? "yigit",
    now,
    mono,
    newId: () => `${device}-${++n}`,
    schedule: w.later,
    hidden: () => page.hidden,
    publish: (s) => {
      published.push(s);
      wire.state(s);
    },
    announce: (s) => {
      announced.push(s);
      wire.state(s);
    },
    trace: (e) => {
      events.push(structuredClone(e));
      debug.onTrace(e);
    },
    syncV2: true,
    ...o.engine,
  } as EngineOptions);
  probe = () => engine.debugInfo();
  player.tell = (st) => engine.onPlayerState(st);
  player.blocked = () => engine.onAutoplayBlocked();
  const tick = () => {
    engine.tick();
    w.later(tick, 250);
  };
  w.later(tick, o.phase ?? 250);
  /** the commands since the last call, with their reasons */
  let seen = 0;
  const calls = () => {
    const out = events.slice(seen).flatMap((e) => (e.type === "call" ? [[e.t === null ? e.cmd : `${e.cmd} ${e.t.toFixed(2)}`, e.why]] : []));
    seen = events.length;
    return out;
  };
  return { engine, player, debug, published, announced, events, page, wire, calls, v2: () => engine.debugInfo().v2! };
}
/** the other phone's state */
let ids = 0;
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
/** what a v2 phone tells with its first Play of a cued video */
const COLD: StartNote = { ver: SYNC_V2.version, kind: "cold", lead: 1300, learned: false };

/** the room holds the video paused at `pos`, on a page that was just opened; three quiet seconds later */
function opened(o: PhoneOptions = {}, pos = 0) {
  const w = world();
  const a = phone(w, o);
  a.engine.applyRemote(other(w, { pos }), "db");
  a.engine.attach(a.player);
  w.pass(3000);
  a.player.log.length = 0;
  a.calls();
  return { w, ...a };
}

describe("R6: the first start of a video that stands at its beginning", () => {
  it("our own Play gives playVideo alone; the room starts 1300 ms later and the video from its very first moment", () => {
    const r = opened();
    const now = r.w.clock.now;
    r.engine.play();
    expect(r.player.log).toEqual(["play"]);
    expect(r.published.at(-1)).toMatchObject({ playing: true, pos: 0, at: now + 1300, start: COLD });
    expect(r.v2().last).toEqual({ by: "own", kind: "cold", seekTo: null, miss: null, lead: 1.3 });
    expect(r.v2().starts.at(-1)).toMatchObject({ kind: "cold", st: PS.CUED, t: 0, seekTo: null, end: null });
    r.w.pass(4000);
    expect(r.player.began).toEqual({ t: 0, at: now + 1300 });
    expect(r.player.log).toEqual(["play"]);
    expect(r.v2()).toMatchObject({ leads: { cold: 1.3 }, samples: { cold: 1 } });
    expect(r.v2().starts.at(-1)).toMatchObject({ ms: 1300, pool: "cold", end: "playing", late: 0 });
  });

  it("the same when the engine itself has cued the video: the room's own new video", () => {
    const w = world();
    const r = phone(w, { habits: { stale: 200 } });
    r.engine.attach(r.player);
    r.engine.load(OTHER, 0);
    w.pass(3000);
    r.engine.play();
    expect(r.player.log).toEqual(["load:0.00:cue", "play"]);
  });

  it("the other phone's play: plain up to 300 ms off, on both sides; beyond that sent to where the room will be", () => {
    /** a play that comes when the room's timeline (already 1300 ms ahead) is `off` ms from what this start would meet */
    const heard = (off: number) => {
      const r = opened();
      r.engine.applyRemote(other(r.w, { playing: true, at: r.w.clock.now + 1300 + off, start: COLD }));
      return { log: r.player.log, last: r.v2().last };
    };
    expect(heard(-45)).toEqual({ log: ["play"], last: { by: "remote", kind: "cold", seekTo: null, miss: expect.closeTo(-0.045, 9), lead: 1.3 } });
    expect(heard(-300).log).toEqual(["play"]);
    expect(heard(-301).log).toEqual(["seek:0.30", "play"]);
    // the room is still to start: its timeline waits at 0, which is where this player is
    expect(heard(700).log).toEqual(["play"]);
    expect(heard(-1300)).toMatchObject({ log: ["seek:1.30", "play"], last: { kind: "cold", seekTo: 1.3, miss: null } });
  });

  it("from any other place, or when it is not certain, the seek stays: no video is started where the room is not", () => {
    // opened at 33.7 s: cued there by the engine, on both phones
    const own = opened({}, 33.7);
    own.engine.play();
    expect(own.player.log).toEqual(["seek:33.70", "play"]);
    const theirs = opened({}, 33.7);
    theirs.engine.applyRemote(other(theirs.w, { pos: 33.7, playing: true, at: theirs.w.clock.now + 1250, start: COLD }));
    expect(theirs.player.log).toEqual(["seek:33.75", "play"]);

    /** our Play at the beginning of the room, the player reporting `st` and `t` */
    const says = (st: number, t: number) => {
      const r = opened();
      r.player.state = () => st;
      r.player.currentTime = () => t;
      r.engine.play();
      return r.player.log;
    };
    expect(says(PS.CUED, 0)).toEqual(["play"]);
    expect(says(PS.CUED, 0.01)).toEqual(["seek:0.00", "play"]);
    expect(says(PS.CUED, 754)).toEqual(["seek:0.00", "play"]);
    expect(says(PS.UNSTARTED, 0)).toEqual(["seek:0.00", "play"]);
    expect(says(PS.ENDED, 0)).toEqual(["seek:0.00", "play"]);
    expect(says(PS.ENDED, 600)).toEqual(["seek:0.00", "play"]);

    // the player stands at the beginning, the room a little further: too little to cue it again
    const near = opened({}, 0.08);
    expect(near.player.currentTime()).toBe(0);
    near.engine.play();
    expect(near.player.log).toEqual(["seek:0.08", "play"]);
  });

  it("a player that gives no time is not taken to stand at 0: the seek stays on both phones, and the JSON says that there was none", () => {
    const own = opened({ habits: { noTime: true } });
    expect([own.player.state(), own.player.currentTime(), own.player.timeKnown()]).toEqual([PS.CUED, 0, false]);
    own.engine.play();
    expect(own.player.log).toEqual(["seek:0.00", "play"]);
    const theirs = opened({ habits: { noTime: true } });
    theirs.engine.applyRemote(other(theirs.w, { playing: true, at: theirs.w.clock.now + 1255, start: COLD }));
    expect(theirs.player.log).toEqual(["seek:0.04", "play"]);
    for (const r of [own, theirs]) {
      expect(r.debug.toJSON().v2!.starts.at(-1)!.from).toEqual({ state: "CUED", t: null });
      // nor does any other measurement show 0 for it: the commands, the states, YouTube's event, the page, the reading
      r.engine.onAutoplayBlocked();
      r.debug.onPage(true);
      const json = r.debug.toJSON();
      expect(json.v2!.log.map((x) => [x.what, x.cur])).toEqual([
        ["seekTo", null],
        ["playVideo", null],
        ["onAutoplayBlocked", null],
        ["PAGE_HIDDEN", null],
      ]);
      expect(json.rows.at(-1)!.steps.map((x) => x.cur)).toEqual(json.rows.at(-1)!.steps.map(() => null));
      expect(r.engine.debugInfo().vt).toBeNull();
      r.w.pass(2000);
      expect(r.player.state()).toBe(PS.PLAYING);
      expect(r.engine.debugInfo().vt).toBeGreaterThan(0);
    }
    // a player that never says whether it knows (another provider's) is believed
    const plain = opened();
    (plain.player as Partial<Tube>).timeKnown = undefined;
    plain.engine.play();
    expect(plain.player.log).toEqual(["play"]);
    expect(plain.debug.toJSON().v2!.starts.at(-1)!.from).toEqual({ state: "CUED", t: 0 });
  });

  it("what YouTube still answers right after a cue is not believed: the place the engine cued last counts", () => {
    // the room moves from the beginning to 33.7 s, and Play comes while the page still reads CUED at 0
    const there = opened({ habits: { stale: 200 } });
    there.engine.applyRemote(other(there.w, { pos: 33.7 }));
    there.w.pass(100);
    expect([there.player.state(), there.player.currentTime()]).toEqual([PS.CUED, 0]);
    there.engine.applyRemote(other(there.w, { playing: true, at: there.w.clock.now + 1300, start: COLD }));
    expect(there.player.log).toEqual(["load:33.70:cue", "seek:0.00", "play"]);
    // our own Play there starts where the room is
    const own = opened({ habits: { stale: 200 } });
    own.engine.applyRemote(other(own.w, { pos: 33.7 }));
    own.w.pass(100);
    own.engine.play();
    expect(own.player.log).toEqual(["load:33.70:cue", "seek:33.70", "play"]);
    // and back: the page still reads 33.7 s, the engine has cued the beginning. It is not said yet, so the seek stays
    const back = opened({ habits: { stale: 200 } }, 33.7);
    back.engine.applyRemote(other(back.w, { pos: 0 }));
    back.w.pass(100);
    back.engine.play();
    expect(back.player.log).toEqual(["load:0.00:cue", "seek:0.00", "play"]);
    // two plays within one answer of YouTube's: it is on its way to 0:40 and still says CUED at 0. The second is sent back
    const twice = opened({ habits: { first: 1000 } });
    const first = other(twice.w, { playing: true, pos: 40, at: twice.w.clock.now + 1255, start: COLD });
    twice.engine.applyRemote(first);
    const { state, currentTime } = twice.player;
    Object.assign(twice.player, { state: () => PS.CUED, currentTime: () => 0 });
    twice.engine.applyRemote(other(twice.w, { playing: true, pos: 0, at: first.at + 1, start: COLD }));
    Object.assign(twice.player, { state, currentTime });
    expect(twice.player.log).toEqual(["seek:40.05", "play", "seek:0.04", "play"]);
    twice.w.pass(2000);
    expect(twice.player.began!.t).toBeCloseTo(0.04, 2);
    // a player attached anew starts from the beginning again, whatever the last one was cued to
    const again = opened({}, 33.7);
    again.engine.detach();
    again.engine.applyRemote(other(again.w, { pos: 0 }));
    const fresh = new Tube(again.w, again.player.h);
    again.engine.attach(fresh);
    again.w.pass(3000);
    again.engine.play();
    expect(fresh.log).toEqual(["play"]);
  });

  it("a slow first load is waited for: 800 to 3500 ms, one playVideo on each phone, both from the very beginning, no question to tap", () => {
    // both phones take as long, 45 ms apart: [load, later start of the room as measured, how far apart they end (ms), jumps of the picture on both (s)]
    const table: [number, number, number, number[][]][] = [];
    for (const first of [800, 1300, 2000, 3000, 3500]) {
      const w = world();
      const a = phone(w, { habits: { first } });
      const b = phone(w, { habits: { first }, device: "dev-b", slot: "zumra", phase: 125 });
      a.wire.state = (s) => w.later(() => b.engine.applyRemote(structuredClone(s)), 45);
      b.wire.state = (s) => w.later(() => a.engine.applyRemote(structuredClone(s)), 45);
      for (const p of [a, b]) p.engine.attach(p.player);
      a.engine.load(OTHER, 0);
      w.pass(3000);
      for (const p of [a, b]) p.player.log.length = 0;
      let asked = false;
      a.engine.play();
      for (let i = 0; i < 100; i++) {
        w.pass(100);
        asked ||= a.engine.snapshot().needsTap || b.engine.snapshot().needsTap;
      }
      expect(asked, `${first}`).toBe(false);
      for (const p of [a, b]) {
        expect(p.player.log.filter((x) => x === "play"), `${first}`).toEqual(["play"]);
        expect(p.player.log[0], `${first}`).toBe("play");
        expect(p.player.began!.t, `${first}`).toBe(0);
        // what was published is our Play alone: no scrub, no pause
        expect(p.published.filter((s) => s.playing && s.videoId === OTHER).length, `${first}`).toBe(p === a ? 1 : 0);
      }
      table.push([
        first,
        Math.round(a.v2().starts.at(-1)!.late!),
        Math.round((b.player.currentTime() - a.player.currentTime()) * 1000),
        [a, b].map((p) => p.player.jumps.map((x) => Math.round(x * 100) / 100)),
      ]);
    }
    expect(table).toEqual([
      [800, -500, -45, [[], []]],
      [1300, 0, -45, [[], []]],
      [2000, 700, -45, [[], []]],
      // more than the drift limit late: moved once on each phone, as the picture comes, over what it is late and a rebuffer
      [3000, 50, 0, [[1.95], [2]]],
      [3500, 50, 0, [[2.45], [2.5]]],
    ]);
  });

  /** two phones, both opening the same new video; the other one hears `net` ms later and ticks `phase` ms after this one */
  function pair(first: [number, number], net: number, phase: number) {
    const w = world();
    const a = phone(w, { habits: { first: first[0] } });
    const b = phone(w, { habits: { first: first[1] }, device: "dev-b", slot: "zumra", phase: 250 + phase });
    a.wire.state = (s) => w.later(() => b.engine.applyRemote(structuredClone(s)), net);
    b.wire.state = (s) => w.later(() => a.engine.applyRemote(structuredClone(s)), net);
    for (const p of [a, b]) p.engine.attach(p.player);
    a.engine.load(OTHER, 0);
    w.pass(3000);
    a.engine.play();
    return { w, a, b };
  }

  it("both load about as late as the drift limit allows: the other phone waits one tick for the measured start and never jumps twice", () => {
    for (const net of [20, 45, 100, 200])
      for (const late of [2100, 2150, 2200, 2250, 2300, 2350])
        for (let phase = 0; phase < 250; phase += 25) {
          const name = JSON.stringify({ net, late, phase });
          const { w, a, b } = pair([late, late], net, phase);
          w.pass(10_000);
          expect([a.player.jumps.length <= 1, b.player.jumps.length <= 1], name).toEqual([true, true]);
          // the sender is within the limit: the room goes by its picture, and the other one is as late: nothing moves
          if (late <= 2250) expect([a.player.jumps, b.player.jumps], name).toEqual([[], []]);
          expect(Math.abs(a.player.currentTime() - b.player.currentTime()), name).toBeLessThan(0.3);
        }
  });

  it("more than the drift limit late: moved as the picture comes; only the other phone waits a little for the measured start, and only just beyond the limit", () => {
    /** how long after the picture came this phone's first correction was given, and by whom (ms) */
    const after = (r: ReturnType<typeof opened>) => {
      const e = r.events.find((x) => x.type === "call" && x.why?.endsWith(":drift"));
      return e?.type === "call" ? [e.why, e.mono - 10_000 - (r.player.began!.at - EPOCH)] : null;
    };
    /** the other phone's play (or our own), heard at once; the picture comes `late` ms after the plan, `back`: 100 ms after the page */
    const start = (late: number, o: { note?: Partial<StartNote>; mine?: boolean; back?: boolean } = {}) => {
      const r = opened({ habits: { first: 1300 + late } });
      if (o.mine) r.engine.play();
      else r.engine.applyRemote(other(r.w, { playing: true, at: r.w.clock.now + 1300, start: { ...COLD, ...o.note } }));
      r.w.pass(1200 + late);
      if (o.back) r.engine.resync();
      r.w.pass(6800 - late);
      return r;
    };
    // the limit is 1000 ms; up to the threshold beyond it is `just beyond`
    const waits = (o?: Parameters<typeof start>[1]) =>
      [990, 1050, 1300, 1310, 1550].map((late) => {
        const r = start(late, o);
        expect(r.player.jumps.length).toBe(late > 1000 ? 1 : 0);
        expect(r.engine.debugInfo().corrections).toBe(late > 1000 ? 1 : 0);
        return after(r);
      });
    const now = ["player:drift", 0];
    expect(waits()).toEqual([null, ["tick:drift", 650], ["tick:drift", 650], now, now]);
    // the return commanded nothing, so there is nothing to let settle first
    expect(waits({ back: true })).toEqual(waits());
    // our own play waits for nobody, nor does this phone where the sender only resumed
    expect(waits({ mine: true })).toEqual([null, now, now, now, now]);
    expect(waits({ note: { kind: "resume" } })).toEqual([null, now, now, now, now]);
    // nor once the sender has told where it really began: a stall later on is corrected as soon as ever
    const stall = (o: Parameters<typeof start>[1], back = 0.85) => {
      const r = start(0, o);
      expect(after(r)).toBeNull();
      const t0 = r.w.clock.now;
      r.player.move(r.player.currentTime() - back); // and 300 ms to load: 0.85 leaves it 1150 ms behind, just beyond the limit
      r.w.pass(3000);
      const e = r.events.find((x) => x.type === "call" && x.why?.endsWith(":drift"));
      return e?.type === "call" ? [e.why, e.mono - 10_000 - (t0 - EPOCH)] : null;
    };
    expect(stall({ note: { began: EPOCH + 3000 + 1300 } })).toEqual(["tick:drift", 750]);
    expect(stall({ mine: true })).toEqual(["tick:drift", 750]);
    // and should the sender never tell, only one just beyond the limit is waited with, not one of 1350 ms
    expect(stall({})).toEqual(["tick:drift", 1000]);
    expect(stall({}, 1.05)).toEqual(["tick:drift", 750]);
  });

  it("a Pause or a jump as soon as the picture is there counts from where the room is, after a slow load and after the page's absence", () => {
    // until the player has been moved it shows 0:00, where nobody else is
    for (const [first, away] of [
      [3500, 0],
      [12_000, 11_000],
    ])
      for (const ms of [0, 50, 200, 400])
        for (const act of ["pause", "+10"] as const) {
          const r = opened({ habits: { first } });
          r.engine.play();
          r.w.pass(200);
          if (away) {
            r.page.hidden = true;
            r.engine.onHidden();
            r.w.pass(away);
            r.page.hidden = false;
            r.engine.resync();
          }
          r.w.pass(first - away - 200 + ms);
          expect(r.player.began).toMatchObject({ t: 0 });
          const room = r.engine.debugInfo().room!;
          if (act === "pause") r.engine.pause();
          else r.engine.seekBy(10);
          const name = JSON.stringify({ first, away, ms, act });
          expect(r.published.at(-1), name).toMatchObject({ playing: act !== "pause" });
          expect(Math.abs(r.published.at(-1)!.pos - room - (act === "pause" ? 0 : 10)), name).toBeLessThan(0.35);
          expect(r.published.length, name).toBe(2);
        }
  });

  it("that move is like every other correction: shown at once, no pause of the user's while it settles, none at the video's end", () => {
    const shown: number[] = [];
    const r = opened({ habits: { first: 3500, reseek: 700 }, engine: { onChange: (x) => shown.push(x.corrections) } });
    r.engine.play();
    r.w.pass(3499);
    expect(shown.at(-1) ?? 0).toBe(0);
    r.w.pass(1);
    expect(r.calls().at(-1)).toEqual(["seek 2.45", "player:drift"]); // 2.2 s, and the 0.25 s that a rebuffer is taken to last at first
    expect(shown.at(-1)).toBe(1);
    r.w.pass(100);
    expect(r.player.state()).toBe(PS.BUFFERING);
    r.player.pause(); // an echo of the seek, or a stall: the engine starts it again
    r.w.pass(5000);
    expect(r.published.length).toBe(1);
    expect(r.player.state()).toBe(PS.PLAYING);
    // the room has reached the video's end meanwhile: the phone that is there says so, nothing is sought here
    const end = opened({ habits: { first: 602_000 } });
    end.engine.play();
    end.page.hidden = true;
    end.engine.onHidden();
    end.w.pass(601_000);
    end.page.hidden = false;
    end.engine.resync();
    end.w.pass(3000);
    expect(end.player.began).toMatchObject({ t: 0 });
    expect(end.engine.debugInfo().room!).toBeGreaterThan(599.5);
    expect(end.player.log).toEqual(["play"]);
  });

  it("from any other place a slow load still looks like a refused start: the tick tries again, as before", () => {
    const r = opened({ habits: { first: 2400 } }, 33.7);
    r.engine.play();
    r.w.pass(2000);
    expect(r.player.log).toEqual(["seek:33.70", "play", "play"]);
    expect(r.v2().starts.at(-1)).toMatchObject({ end: "retry", st: PS.CUED, t: 33.7, seekTo: 33.7 });
  });

  it("a start sent ahead on purpose is not sent back by the next try: the second video of a slow phone starts as planned", () => {
    // the first video took 2045 ms here and 1297 ms on the other phone (both measured on iPhones); each plans with its own from now on
    const r = opened({ habits: { first: 2045 } });
    r.engine.applyRemote(other(r.w, { playing: true, at: r.w.clock.now + 1255, start: COLD }));
    r.w.pass(6000);
    expect(r.v2().leads.cold).toBeCloseTo(2.045, 3);
    r.engine.applyRemote(other(r.w, { videoId: OTHER, playing: false, pos: 0 }));
    r.w.pass(4000);
    r.player.log.length = 0;
    r.calls();
    const at = r.w.clock.now;
    r.engine.applyRemote(other(r.w, { videoId: OTHER, playing: true, pos: 0, at: at + 1252, start: { ...COLD, lead: 1297, learned: true } }));
    let asked = false;
    for (let ms = 0; ms < 2045; ms += 5) {
      r.w.pass(5);
      asked ||= r.engine.snapshot().needsTap;
    }
    expect(r.calls()).toEqual([
      ["seek 0.79", "room:place"],
      ["play", "room:start"],
      ["play", "tick:retry"],
    ]);
    expect(asked).toBe(false);
    expect(r.player.began).toEqual({ t: expect.closeTo(0.793, 3), at: at + 2045 });
    expect(Math.abs(r.player.currentTime() - r.engine.debugInfo().room!)).toBeLessThan(0.01);
  });

  it("once the room has passed the place a start was sent to, or the player has left it, the next try sends it to the room, as before", () => {
    const r = opened({ habits: { first: 600 } });
    r.engine.play();
    r.w.pass(4000);
    expect(r.v2().leads.cold).toBeCloseTo(0.6, 3);
    r.engine.load(OTHER, 33.7);
    r.w.pass(4000);
    r.player.h.first = 2400;
    r.calls();
    r.engine.play();
    r.w.pass(1600);
    const [place, start, again, retry] = r.calls();
    expect([place, start, retry]).toEqual([["seek 33.70", "own:place"], ["play", "own:start"], ["play", "tick:retry"]]);
    expect(again).toEqual([expect.stringMatching(/^seek 34\.[3-7]\d$/), "tick:retry"]);
    // and so is one that stands somewhere else by then: somebody dragged YouTube's bar while it loaded
    const moved = opened({ habits: { first: 4000 } }, 33.7);
    moved.engine.play();
    moved.w.pass(700);
    moved.player.move(300);
    moved.w.pass(900);
    expect(moved.calls().slice(2)).toEqual([
      [expect.stringMatching(/^seek 33\.[7-9]\d$/), "tick:retry"],
      ["play", "tick:retry"],
    ]);
  });

  it("a refused start is tried again and then asks for a tap, as before, whether YouTube says so or not", () => {
    for (const refuse of ["event", "silent"] as const) {
      const r = opened({ habits: { refuse } });
      r.engine.applyRemote(other(r.w, { playing: true, at: r.w.clock.now + 1255, start: COLD }));
      let asked = 0;
      for (let ms = 0; ms < 6000 && !asked; ms += 10) {
        r.w.pass(10);
        if (r.engine.snapshot().needsTap) asked = ms + 10;
      }
      expect(r.player.log, refuse).toEqual(["play", "play"]);
      expect(asked, refuse).toBe(2750);
      expect(r.v2().starts.at(-1), refuse).toMatchObject({ end: "retry", blocked: refuse === "event" ? 300 : null });
      // the tap: the player is sent to the room and started, by the user this time
      r.player.h.refuse = null;
      r.engine.unlock();
      expect(r.player.log.slice(2), refuse).toEqual([expect.stringMatching(/^seek:/), "play"]);
      r.w.pass(5000);
      expect(r.engine.snapshot().needsTap, refuse).toBe(false);
      expect(r.player.state(), refuse).toBe(PS.PLAYING);
    }
  });

  it("a player that stays BUFFERING for good asks for a tap after 5 s instead of waiting forever; a tap starts it", () => {
    for (const mine of [true, false]) {
      const r = opened({ habits: { refuse: "stuck" } });
      const at = r.w.clock.now;
      if (mine) r.engine.play();
      else r.engine.applyRemote(other(r.w, { playing: true, at: at + 1255, start: COLD }));
      r.w.pass(4990);
      expect(r.engine.snapshot().needsTap).toBe(false);
      r.w.pass(260);
      expect(r.engine.snapshot().needsTap).toBe(true);
      expect(r.player.log).toEqual(["play"]);
      r.player.h.refuse = null;
      r.engine.unlock();
      r.w.pass(5000);
      expect(r.engine.snapshot().needsTap).toBe(false);
      expect(r.player.state()).toBe(PS.PLAYING);
      // on the room's timeline, and that start teaches nothing
      expect(Math.abs(r.player.currentTime() - r.engine.debugInfo().room!)).toBeLessThan(TUNING.driftMax);
      expect(r.v2().samples.cold).toBe(0);
    }
  });

  it("only the first load without a seek asks so: BUFFERING at any other time is waited for, as before", () => {
    // a resume whose data never comes: the engine has never asked there, and does not now
    const r = opened();
    r.engine.play();
    r.w.pass(3000);
    r.engine.pause();
    r.w.pass(1000);
    r.player.h.start = 60_000;
    r.engine.play();
    r.w.pass(20_000);
    expect(r.player.state()).toBe(PS.BUFFERING);
    expect(r.engine.snapshot().needsTap).toBe(false);
  });

  it("a start that was placed is never asked for so either, not even when a start without a seek was given up before it", () => {
    // as before R6: BUFFERING for good after a seek (never seen) is waited for
    const quiet = (r: Pick<ReturnType<typeof opened>, "w" | "engine">, player: Tube) => {
      expect(player.log.slice(-2)).toEqual([expect.stringMatching(/^seek:/), "play"]);
      for (let ms = 0; ms < 12_000; ms += 250) {
        r.w.pass(250);
        expect([ms, player.state(), r.engine.snapshot().needsTap]).toEqual([ms, PS.BUFFERING, false]);
      }
    };
    const habits = { first: Number.POSITIVE_INFINITY, seekBuffers: true };
    const placed = opened({ habits }, 33.7);
    placed.engine.play();
    quiet(placed, placed.player);
    /** a start from the beginning, still loading after four seconds */
    const loading = () => {
      const r = opened({ habits });
      r.engine.play();
      r.w.pass(4000);
      expect([r.player.state(), r.player.log]).toEqual([PS.BUFFERING, ["play"]]);
      return r;
    };
    // another video, opened at 0:33
    const video = loading();
    video.engine.load(OTHER, 33.7);
    video.w.pass(3000);
    video.engine.play();
    quiet(video, video.player);
    // paused and played again
    const paused = loading();
    paused.engine.pause();
    paused.w.pass(3000);
    paused.engine.play();
    quiet(paused, paused.player);
    // another player
    const anew = loading();
    const second = new Tube(anew.w, { ...anew.player.h });
    second.tell = anew.player.tell;
    anew.player.tell = () => {};
    anew.engine.attach(second);
    quiet(anew, second);
  });

  it("a seek during the first load gives it five seconds more before the question; once asked, it stays until the video plays", () => {
    const r = opened({ habits: { refuse: "stuck" } });
    const asked = () => r.engine.snapshot().needsTap;
    r.engine.play();
    r.w.pass(4000);
    r.engine.seekTo(30);
    r.w.pass(4990);
    expect([r.player.state(), asked()]).toEqual([PS.BUFFERING, false]);
    r.w.pass(260);
    expect(asked()).toBe(true);
    // the tap starts it, slowly
    r.player.h.refuse = null;
    r.player.h.first = 6000;
    r.engine.unlock();
    r.w.pass(5990);
    expect(asked()).toBe(true);
    r.w.pass(20);
    expect([asked(), r.player.log.at(-1)]).toEqual([false, "seek:41.25"]); // it plays, and rejoins the room
    r.w.pass(1000);
    expect([r.player.state(), asked()]).toEqual([PS.PLAYING, false]);
  });

  it("a video that comes up somewhere else by itself is no scrub: the other phone is not moved, this one goes back to the room", () => {
    // a signed-in account may resume at its last place. The page may read PLAYING before it is told of it
    for (const tellsLate of [0, 400])
      for (const mine of [true, false]) {
        const name = JSON.stringify({ tellsLate, mine });
        const r = opened({ habits: { comesUpAt: 300, tellsLate } });
        if (mine) r.engine.play();
        else r.engine.applyRemote(other(r.w, { playing: true, at: r.w.clock.now + 1255, start: COLD }));
        const sent = r.published.length;
        r.w.pass(1300);
        expect(r.player.began!.t, name).toBe(300);
        r.w.pass(3700);
        expect(r.published.length, name).toBe(sent);
        expect(r.engine.debugInfo().corrections, name).toBe(1);
        // as the picture comes, whichever way; if the page read PLAYING first, the 250 ms check has seen it and moves it as ever
        expect(r.calls().at(-1)![1], name).toBe(tellsLate ? "tick:drift" : "player:drift");
        expect(r.player.jumps, name).toEqual([expect.closeTo(-300, 0)]);
        expect(Math.abs(r.player.currentTime() - r.engine.debugInfo().room!), name).toBeLessThan(0.3);
        // a scrub from now on is the user's, as ever
        r.player.move(120);
        r.w.pass(1000);
        expect(r.published.length, name).toBe(sent + 1);
        expect(r.published.at(-1), name).toMatchObject({ playing: true });
        expect(r.published.at(-1)!.pos, name).toBeGreaterThan(119);
      }
    // it may show that place while it still says BUFFERING
    const early = opened({ habits: { first: 2000 } });
    early.engine.play();
    early.w.pass(600);
    early.player.turnsUp(300);
    early.w.pass(600);
    expect([early.player.state(), early.player.currentTime()]).toEqual([PS.BUFFERING, 300]);
    early.w.pass(4000);
    expect(early.published.map((x) => [x.playing, x.pos])).toEqual([[true, 0]]);
    expect(Math.abs(early.player.currentTime() - early.engine.debugInfo().room!)).toBeLessThan(0.3);
  });

  it("that holds until the video has played here once: after a Pause during the first load too, and for one loaded into a room that plays", () => {
    // it says BUFFERING at 0:00 and then plays at 5:00, which looks just like a scrub
    const habits: Partial<Habits> = { comesUpAt: 300, first: 2000, seekBuffers: true };
    const quiet = (r: ReturnType<typeof phone> & { w: World }, sent: number, name: string) => {
      r.w.pass(9000);
      expect(r.player.began!.t, name).toBe(300);
      expect(r.published.length, name).toBe(sent);
      expect(r.engine.snapshot().shared, name).toMatchObject({ playing: true });
      expect(Math.abs(r.player.currentTime() - r.engine.debugInfo().room!), name).toBeLessThan(TUNING.driftMax);
      expect(r.engine.debugInfo().room!, name).toBeLessThan(20);
      r.player.move(120);
      r.w.pass(1000);
      expect(r.published.length, name).toBe(sent + 1);
      expect(r.published.at(-1)!.pos, name).toBeGreaterThan(119);
    };
    for (const tellsLate of [0, 400])
      for (const mine of [true, false]) {
        const r = opened({ habits: { ...habits, tellsLate } });
        const press = (playing: boolean) => {
          if (mine) return playing ? r.engine.play() : r.engine.pause();
          const at = Math.max(r.w.clock.now + (playing ? 800 : 0), r.engine.shared!.at + 1);
          expect(r.engine.applyRemote(other(r.w, { playing, at }))).toBe(true);
        };
        press(true);
        r.w.pass(700);
        press(false);
        r.w.pass(3000);
        expect(r.player.began).toBeNull();
        press(true);
        quiet(r, r.published.length, JSON.stringify({ tellsLate, mine }));
      }
    // a video has played here; then the room plays another one, which loads for longer than a new video's reports are ignored
    const joined = opened({ habits: { ...habits, first: TUNING.loadSuppressMs + 1500 } });
    joined.engine.play();
    joined.w.pass(9000);
    expect(joined.player.state()).toBe(PS.PLAYING);
    joined.player.log.length = 0;
    joined.engine.applyRemote(other(joined.w, { videoId: OTHER, playing: true }));
    expect(joined.player.log).toEqual(["load:0.00:auto"]);
    quiet(joined, 1, "joined");
    // right after the cue the page still reads the video before it, paused at its beginning: that one had played, not this one
    for (const tellsLate of [0, 400]) {
      const w = world();
      const next = { ...phone(w, { habits: { ...habits, stale: 300, tellsLate } }), w };
      next.engine.applyRemote(other(w, {}), "db");
      next.engine.attach(next.player);
      w.pass(3000);
      next.engine.play();
      w.pass(9000);
      next.engine.seekTo(0);
      w.pass(100);
      next.engine.pause();
      w.pass(3000);
      expect([next.player.state(), next.player.currentTime()]).toEqual([PS.PAUSED, expect.closeTo(0, 0)]);
      next.player.began = null;
      next.engine.load(OTHER, 0);
      w.pass(3000);
      next.player.log.length = 0;
      next.engine.play();
      expect(next.player.log).toEqual(["play"]);
      quiet(next, next.published.length, `next ${tellsLate}`);
    }
  });

  it("the user acts while the first load runs: Pause stops it for good, Play starts it again, +30 s starts it there", () => {
    const paused = opened({ habits: { first: 2000 } });
    paused.engine.play();
    paused.w.pass(700);
    paused.engine.pause();
    expect(paused.published.at(-1)).toMatchObject({ playing: false, pos: 0 });
    paused.w.pass(6000);
    expect(paused.player.began).toBeNull();
    expect(paused.player.log).toEqual(["play", "pause"]);
    expect(paused.engine.snapshot().needsTap).toBe(false);
    expect(paused.v2().starts.at(-1)).toMatchObject({ end: "own", ms: null });
    // YouTube says UNSTARTED now, which could be any place: the seek is back
    paused.engine.play();
    expect(paused.player.log.slice(2)).toEqual(["seek:0.00", "play"]);

    const moved = opened({ habits: { first: 2000 } });
    const lead = moved.engine.debugInfo().seekLead;
    moved.engine.play();
    moved.w.pass(700);
    moved.engine.seekTo(30);
    expect(moved.published.at(-1)).toMatchObject({ playing: true, pos: 30 });
    moved.w.pass(8000);
    expect(moved.player.began!.t).toBeGreaterThanOrEqual(30);
    expect(moved.player.state()).toBe(PS.PLAYING);
    // the first load is no rebuffer: how far ahead a seek aims is not learned from it
    expect(moved.player.log.slice(0, 2)).toEqual(["play", `seek:${(30 + lead).toFixed(2)}`]);
    expect(moved.v2().starts.map((x) => x.end)).toEqual(["own"]);
  });

  it("the other phone's Pause holds, wherever the first load stands: nothing starts later, nothing is sent, the video waits at the room's place", () => {
    // `pos`: where the room stood; `kind`: how the start was given
    for (const [kind, pos, first] of [
      ["plain", 0, 1300],
      ["plain", 0, 2045],
      ["plain", 0, 3000],
      ["placed", 33.7, 2045],
      ["placed", 33.7, 3000],
      ["loaded", 33.7, 3000],
    ] as const)
      for (let ms = 0; ms < first; ms += 100) {
        const name = JSON.stringify({ kind, first, ms });
        const r = opened({ habits: { first } }, kind === "loaded" ? 0 : pos);
        const play = other(r.w, { videoId: kind === "loaded" ? OTHER : VID, playing: true, pos, at: r.w.clock.now + 1255, start: COLD });
        r.engine.applyRemote(play);
        r.w.pass(ms);
        // as the other phone makes it: never older than its Play, at the place its own player shows
        const at = Math.max(r.w.clock.now, play.at + 1);
        const where = pos + (at - play.at) / 1000 + (ms > 1300 ? 0.2 : 0);
        expect(r.engine.applyRemote(other(r.w, { videoId: play.videoId, playing: false, pos: where, at })), name).toBe(true);
        r.w.pass(8000);
        expect([r.player.began, r.published.length, r.engine.shared?.playing, r.engine.snapshot().needsTap], name).toEqual([null, 0, false, false]);
        expect(Math.abs(r.player.currentTime() - where), name).toBeLessThanOrEqual(0.1);
      }
  });

  it("a Pause that arrives while the page still reads the state before our playVideo stops the player all the same", () => {
    // measured on a computer: the page reads CUED for some 100 ms after playVideo
    for (const [pos, commands] of [
      [0, ["play", "pause"]],
      [33.7, ["seek:33.75", "play", "pause"]],
    ] as const) {
      const r = opened({ habits: { first: 2045 } }, pos);
      const play = other(r.w, { playing: true, pos, at: r.w.clock.now + 1255, start: COLD });
      r.engine.applyRemote(play);
      const state = r.player.state;
      r.player.state = () => PS.CUED;
      r.engine.applyRemote(other(r.w, { playing: false, pos, at: play.at + 1 }));
      r.player.state = state;
      r.w.pass(8000);
      expect(r.player.log, String(pos)).toEqual(commands);
      expect([r.player.began, r.published.length], String(pos)).toEqual([null, 0]);
    }
    // a resume: PAUSED is read until YouTube has begun it
    const r = opened();
    r.engine.play();
    r.w.pass(4000);
    r.engine.pause();
    r.w.pass(2000);
    r.player.log.length = 0;
    const play = other(r.w, { playing: true, pos: r.player.currentTime(), at: r.w.clock.now + 250 });
    r.engine.applyRemote(play);
    const state = r.player.state;
    r.player.state = () => PS.PAUSED;
    r.engine.applyRemote(other(r.w, { playing: false, pos: play.pos, at: play.at + 1 }));
    r.player.state = state;
    r.w.pass(3000);
    expect([r.player.log, r.player.state()]).toEqual([["play", "pause"], PS.PAUSED]);
    // and a player that was not told to play is told nothing: a video that only waits, cued or paused
    r.player.log.length = 0;
    r.engine.applyRemote(other(r.w, { playing: false, pos: play.pos, at: r.w.clock.now }));
    const waits = opened();
    waits.engine.applyRemote(other(waits.w, { playing: false, pos: 0 }));
    expect([r.player.log, waits.player.log]).toEqual([[], []]);
  });

  it("+30 s during the first load teaches no seek time; a seek while it plays does, as before", () => {
    const r = opened({ habits: { first: 1000 } });
    const lead = r.engine.debugInfo().seekLead;
    r.engine.play();
    r.w.pass(700);
    r.engine.seekTo(30);
    r.w.pass(1050);
    expect(r.player.state()).toBe(PS.PLAYING);
    expect(r.engine.debugInfo().seekLead).toBe(lead);
    r.w.pass(3000);
    r.player.h.reseek = 900;
    r.engine.seekTo(60);
    r.w.pass(2000);
    expect(r.engine.debugInfo().seekLead).toBeCloseTo(lead * 0.7 + 0.9 * 0.3, 9);
  });

  it("nor does +10 s pressed twice during it, whatever the player says after the first; right after PLAYING it counts again", () => {
    for (const seekBuffers of [false, true]) {
      const r = opened({ habits: { first: 900, seekBuffers } });
      const lead = r.engine.debugInfo().seekLead;
      r.engine.play();
      r.w.pass(400);
      r.engine.seekTo(10);
      r.w.pass(400);
      r.engine.seekTo(20);
      r.w.pass(950);
      expect([r.player.state(), r.player.began!.t >= 20], `${seekBuffers}`).toEqual([PS.PLAYING, true]);
      expect(r.engine.debugInfo().seekLead, `${seekBuffers}`).toBe(lead);
    }
    // PLAYING was told between two of the 250 ms checks: a seek before the next one is a rebuffer like any other
    const r = opened({ habits: { first: 1300, reseek: 900 } });
    const lead = r.engine.debugInfo().seekLead;
    r.engine.play();
    r.w.pass(1300);
    expect(r.player.state()).toBe(PS.PLAYING);
    r.engine.seekTo(30);
    r.w.pass(2000);
    expect(r.engine.debugInfo().seekLead).toBeCloseTo(lead * 0.7 + 0.9 * 0.3, 9);
  });

  it("a scrub counts as soon as the video plays, even if YouTube never says PLAYING", () => {
    const r = opened();
    r.player.tell = () => {};
    r.engine.play();
    r.w.pass(3000);
    expect(r.player.state()).toBe(PS.PLAYING);
    const sent = r.published.length;
    r.player.move(120);
    r.w.pass(1000);
    expect(r.published.length).toBe(sent + 1);
    expect(r.published.at(-1)!.pos).toBeGreaterThan(119);
    // and as soon as YouTube says it: this one stalls before the next check and is dragged on meanwhile
    const stalls = opened({ habits: { reseek: 900 } });
    stalls.engine.play();
    stalls.w.pass(1300 + 50);
    expect(stalls.player.state()).toBe(PS.PLAYING);
    stalls.player.move(stalls.player.currentTime());
    stalls.w.pass(250);
    stalls.player.move(120);
    stalls.w.pass(250);
    expect(stalls.player.state()).toBe(PS.BUFFERING);
    expect(stalls.published.map((x) => x.pos)).toEqual([0, 120]);
  });

  it("the room changes while the first load runs: the other phone's pause, seek and new video count at once", () => {
    const during = (p: Partial<PlaybackState>, first = 2000) => {
      const r = opened({ habits: { first } });
      r.engine.play();
      r.w.pass(700);
      r.engine.applyRemote(other(r.w, { at: r.w.clock.now + 1400, ...p }));
      return r;
    };
    const stop = during({ playing: false, pos: 0 });
    stop.w.pass(6000);
    expect([stop.player.began, stop.player.log]).toEqual([null, ["play", "pause"]]);
    const video = during({ videoId: OTHER, playing: false, pos: 12 });
    video.w.pass(6000);
    expect([video.player.began, video.player.log]).toEqual([null, ["play", "load:12.00:cue"]]);
    const seek = during({ playing: true, pos: 40 });
    seek.w.pass(9000);
    expect(seek.player.began!.t).toBeGreaterThanOrEqual(40);
    expect(Math.abs(seek.player.currentTime() - seek.engine.debugInfo().room!)).toBeLessThan(TUNING.driftMax);
    for (const r of [stop, video, seek]) {
      expect(r.published.filter((s) => s.device === "dev-a").length).toBe(1);
      expect(r.engine.snapshot().needsTap).toBe(false);
    }
  });

  it("the page goes away and comes back during the first load: it goes on, and what it takes teaches nothing false", () => {
    const r = opened({ habits: { first: 2000 } });
    r.engine.play();
    r.w.pass(500);
    r.page.hidden = true;
    r.engine.onHidden();
    r.w.pass(1000);
    r.page.hidden = false;
    r.engine.resync();
    r.w.pass(5000);
    expect(r.player.state()).toBe(PS.PLAYING);
    expect(r.player.began!.t).toBe(0);
    expect(r.v2()).toMatchObject({ samples: { cold: 1 }, leads: { cold: 2 } });
    expect(r.published.length).toBe(1);
    expect(r.engine.snapshot().needsTap).toBe(false);
    expect(Math.abs(r.player.currentTime() - r.engine.debugInfo().room!)).toBeLessThan(TUNING.driftMax);
  });

  it("comes back while the room is well on: the first load is left alone; a newer play sends it on; the 5 s to the question count from the return", () => {
    const away = (first: number, ms: number, during: (r: ReturnType<typeof opened>) => void = () => {}) => {
      const r = opened({ habits: { first } });
      r.engine.play();
      r.w.pass(700);
      r.page.hidden = true;
      r.engine.onHidden();
      r.w.pass(ms / 2);
      during(r);
      r.w.pass(ms / 2);
      r.page.hidden = false;
      return r;
    };
    // 2.7 s to load, back after 1.8 s: a seek then would load anew. One start, one move as the picture comes, no question
    const r = away(2700, 1100);
    r.engine.resync();
    r.w.pass(8000);
    expect(r.player.log).toEqual(["play", expect.stringMatching(/^seek:/)]);
    expect(r.events.flatMap((e) => (e.type === "call" ? [e.why] : []))).toEqual(["own:start", "player:drift"]);
    expect(Math.abs(r.player.currentTime() - r.engine.debugInfo().room!)).toBeLessThan(0.35);
    // the other phone goes to 1:20 meanwhile: there at once, not only with the return
    const moved = away(2700, 1100, (x) => {
      x.engine.applyRemote(other(x.w, { playing: true, pos: 80, at: x.w.clock.now + 100 }));
      expect(x.player.log).toEqual(["play", "seek:80.25"]);
    });
    moved.engine.resync();
    moved.w.pass(9000);
    expect(moved.player.began!.t).toBeGreaterThan(80);
    expect(Math.abs(moved.player.currentTime() - moved.engine.debugInfo().room!)).toBeLessThan(TUNING.driftMax);
    // six seconds away, still loading: the question comes 5 s after the page's first look, not at once
    const long = away(20_000, 6000);
    let asked = 0;
    long.engine.resync();
    for (let ms = 250; ms <= 8000 && !asked; ms += 250) {
      long.w.pass(250);
      if (long.engine.snapshot().needsTap) asked = ms;
    }
    expect([asked, long.player.log]).toEqual([5250, ["play"]]);
    // it had loaded while the page was away, but nobody has told the engine yet: then it is sent to the room at once
    const loaded = away(2700, 5000);
    expect(loaded.player.state()).toBe(PS.PLAYING);
    const late = opened({ habits: { first: 2700, tellsLate: 400 } });
    late.engine.play();
    late.w.pass(700);
    late.page.hidden = true;
    late.engine.onHidden();
    late.w.pass(2000 + 20);
    late.page.hidden = false;
    expect(late.player.state()).toBe(PS.PLAYING);
    late.engine.resync();
    expect(late.player.log).toEqual(["play", expect.stringMatching(/^seek:1\.[67]/)]);
    // only a first load is left alone: a video that had played and stalled meanwhile is sent to the room at once, as before
    const stalled = opened({ habits: { reseek: 9000 } });
    stalled.engine.play();
    stalled.w.pass(4000);
    stalled.page.hidden = true;
    stalled.engine.onHidden();
    stalled.player.move(stalled.player.currentTime());
    stalled.w.pass(3000);
    stalled.page.hidden = false;
    expect(stalled.player.state()).toBe(PS.BUFFERING);
    stalled.engine.resync();
    expect(stalled.player.log).toEqual(["play", expect.stringMatching(/^seek:[56]\./)]);
  });

  it("a Pause or a jump during the first load counts from where the room is, not from the 0:00 the loading player still shows", () => {
    // this phone still loads, the other one has played since the room started: it is not thrown back
    const pair = (first: number) => {
      const w = world();
      const a = phone(w, { habits: { first } });
      const b = phone(w, { habits: { first: 1300 }, device: "dev-b", slot: "zumra", phase: 125 });
      a.wire.state = (s) => w.later(() => b.engine.applyRemote(structuredClone(s)), 45);
      b.wire.state = (s) => w.later(() => a.engine.applyRemote(structuredClone(s)), 45);
      for (const p of [a, b]) p.engine.attach(p.player);
      a.engine.load(OTHER, 0);
      w.pass(3000);
      a.engine.play();
      return { w, a, b };
    };
    for (const ms of [500, 1000, 1500, 2000, 3000, 4000]) {
      // the room starts 1.3 s after our Play
      const room = Math.max(0, (ms - 1300) / 1000);
      const stop = pair(4500);
      stop.w.pass(ms);
      expect(stop.a.player.state()).toBe(PS.BUFFERING);
      expect(stop.a.player.currentTime()).toBe(0);
      stop.a.engine.pause();
      expect(stop.a.published.at(-1)!.pos, `Pause after ${ms} ms`).toBeCloseTo(room, 2);
      stop.w.pass(5000);
      for (const p of [stop.a, stop.b]) expect(p.player.state()).not.toBe(PS.PLAYING);
      expect(Math.abs(stop.b.player.currentTime() - room)).toBeLessThan(0.2);
      expect(stop.a.player.began).toBeNull();
      // and both go on from there
      stop.a.engine.play();
      expect(stop.a.player.log.slice(-2)).toEqual([`seek:${room.toFixed(2)}`, "play"]);

      const on = pair(4500);
      on.w.pass(ms);
      on.a.engine.seekBy(10);
      expect(on.a.published.at(-1)!.pos, `+10 s after ${ms} ms`).toBeCloseTo(room + 10, 2);
    }
    // the page was away for a minute, its load stood still: a Pause just after the return stops the room where it is
    for (const ms of [0, 600, 1400]) {
      const r = opened({ habits: { first: 90_000, seekBuffers: true } });
      r.engine.play();
      r.w.pass(700);
      r.page.hidden = true;
      r.engine.onHidden();
      r.w.pass(60_000);
      r.page.hidden = false;
      r.engine.resync();
      r.w.pass(ms);
      const room = r.engine.debugInfo().room!;
      expect(room).toBeGreaterThan(59);
      r.engine.pause();
      expect(r.published.at(-1)).toMatchObject({ playing: false });
      expect(Math.abs(r.published.at(-1)!.pos - room), `${ms} ms after the return`).toBeLessThan(0.1);
    }
    // once it plays, its own time counts again, whatever the room's says
    const own = opened({ habits: { first: 2000 } });
    own.engine.play();
    own.w.pass(2200);
    own.engine.pause();
    expect(own.published.at(-1)!.pos).toBeCloseTo(0.2, 2);
  });

  it("1300 ms is tried for the first start of a video only: one that was started before is planned with 800 ms, as before, until a start was measured", () => {
    /** what the room was told: how long after the Play it starts (ms) */
    const plays = (r: { engine: SyncEngine; published: PlaybackState[]; w: World }) => {
      r.engine.play();
      const s = r.published.at(-1)!;
      expect(s).toMatchObject({ playing: true, start: { kind: "cold", learned: false, lead: s.at - r.w.clock.now } });
      return s.at - r.w.clock.now;
    };
    // paused while it still loaded: its data may be there by now
    const r = opened({ habits: { first: 2000 } });
    expect(plays(r)).toBe(1300);
    r.w.pass(700);
    r.engine.pause();
    r.w.pass(3000);
    expect(r.player.state()).toBe(PS.UNSTARTED);
    expect(plays(r)).toBe(800);
    expect(r.v2().starts.at(-1)).toMatchObject({ kind: "cold", seekTo: 0, lead: 0.8 });
    // cued again at another place, it is still that video
    r.w.pass(300);
    r.engine.pause();
    r.engine.seekTo(30);
    r.w.pass(3000);
    expect([r.player.log.at(-1), r.player.state()]).toEqual(["load:30.00:cue", PS.CUED]);
    expect(plays(r)).toBe(800);
    r.w.pass(300);
    r.engine.pause();
    // another video, or a new player (the page was built anew), starts for the first time
    r.engine.load(OTHER, 0);
    r.w.pass(3000);
    expect(plays(r)).toBe(1300);
    r.w.pass(300);
    r.engine.pause();
    r.engine.detach();
    const fresh = new Tube(r.w, r.player.h);
    fresh.id = OTHER;
    fresh.tell = (st) => r.engine.onPlayerState(st);
    r.engine.attach(fresh);
    r.w.pass(3000);
    expect(plays(r)).toBe(1300);
    // a start that was measured counts for every one of them
    r.w.pass(6000);
    expect(r.v2()).toMatchObject({ samples: { cold: 1 }, leads: { cold: 2 } });
    r.engine.load(VID, 0);
    r.w.pass(3000);
    r.engine.play();
    expect(r.published.at(-1)!.at - r.w.clock.now).toBe(2000);
    r.w.pass(300);
    r.engine.pause();
    r.w.pass(3000);
    r.engine.play();
    expect(r.published.at(-1)!.at - r.w.clock.now).toBe(2000);

    // it was loaded for a room that already plays: that was its first start, though it had not come up yet
    const into = opened();
    into.engine.applyRemote(other(into.w, { videoId: OTHER, playing: true, pos: 50 }));
    into.w.pass(300);
    into.engine.pause();
    into.w.pass(3000);
    expect([into.player.log, into.player.state()]).toEqual([["load:50.00:auto", "pause"], PS.UNSTARTED]);
    expect(plays(into)).toBe(800);

    // played to its end by the user on YouTube's own controls: no start of ours, but no first load either
    const over = opened();
    over.player.state = () => PS.ENDED;
    expect(plays(over)).toBe(800);

    // the other phone's play: by its own plan; without one (the default start, another version) by the same rule
    const joins = (begun: boolean, start?: StartNote) => {
      const x = opened({ habits: { first: 2000 } }, 20);
      if (begun) {
        x.engine.play();
        x.w.pass(300);
        x.engine.pause();
        x.w.pass(3000);
      }
      x.player.log.length = 0;
      expect(x.engine.applyRemote(other(x.w, { playing: true, pos: 20, at: x.w.clock.now, start }))).toBe(true);
      return [x.player.log[0], x.v2().last!.lead];
    };
    expect(joins(false)).toEqual(["seek:21.30", 1.3]);
    expect(joins(true)).toEqual(["seek:20.80", 0.8]);
    expect(joins(true, COLD)).toEqual(["seek:21.30", 1.3]);
    expect(joins(false, { ...COLD, lead: 800 })).toEqual(["seek:20.80", 0.8]);
  });

  it("planStart: only with `atBeginning`, only a cold player, only within the threshold", () => {
    const s = other(world(), { playing: true, pos: 0, at: EPOCH + 1200 });
    const plan = (p: Partial<Parameters<typeof planStart>[0]>) =>
      planStart({ st: PS.CUED, t: 0, s, now: EPOCH, duration: 600, lead: { ...SYNC_V2.prior }, threshold: 0.3, atBeginning: true, ...p });
    expect(plan({})).toEqual({ kind: "cold", seekTo: null, miss: expect.closeTo(-0.1, 9) });
    expect(plan({ atBeginning: undefined })).toEqual({ kind: "cold", seekTo: expect.closeTo(0.1, 9), miss: null });
    expect(plan({ now: EPOCH + 200 })).toMatchObject({ seekTo: null, miss: expect.closeTo(-0.3, 9) });
    expect(plan({ now: EPOCH + 201 })).toMatchObject({ seekTo: expect.closeTo(0.301, 9), miss: null });
    // a paused player goes by the rule for paused ones, whatever it is told
    expect(plan({ st: PS.PAUSED })).toEqual(plan({ st: PS.PAUSED, atBeginning: false }));
  });
});

describe("R7: one extremely slow resume does not plan the next ones", () => {
  /** the resume estimate as the engine makes it, after these starts (ms): what it plans with, and how many it holds back */
  const after = (...starts: number[]) => {
    const e = new StartEstimate(SYNC_V2.prior.resume, 20, SYNC_V2.prior.resume + TUNING.driftMax);
    for (const x of starts) expect(e.add(x)).toBe(true);
    expect(e.count).toBe(Math.min(starts.length, SYNC_V2.samples)); // none is thrown away
    return [Math.round(e.value() * 1000), e.held, e.learned];
  };

  it("1892 ms (measured once on the iPhone, among 273 to 293) at any place: planned with a normal start every time", () => {
    expect(after(1892)).toEqual([250, 1, false]);
    expect(after(1892, 283)).toEqual([283, 1, true]);
    expect(after(283, 1892)).toEqual([283, 1, true]);
    // from the third on the median leaves it out by itself, so every sample counts
    for (const xs of [
      [1892, 283, 293],
      [283, 1892, 293],
      [283, 293, 1892],
    ])
      expect(after(...xs)).toEqual([293, 0, true]);
    expect(after(1892, 283, 293, 273, 288)).toEqual([288, 0, true]);
  });

  it("normal starts count at once, however few; the line lies at the prior plus the drift limit", () => {
    expect(after(283)).toEqual([283, 0, true]);
    expect(after(700)).toEqual([700, 0, true]);
    expect(after(283, 701)).toEqual([492, 0, true]);
    expect(after(1250)).toEqual([1250, 0, true]);
    expect(after(1251)).toEqual([250, 1, false]);
  });

  it("a phone that really is that slow is learned at the third start, and one that recovers is learned back", () => {
    expect(after(1892, 1892)).toEqual([250, 2, false]);
    expect(after(1892, 1892, 1892)).toEqual([1892, 0, true]);
    expect(after(1892, 1892, 1892, 283, 283)).toEqual([1892, 0, true]);
    expect(after(1892, 1892, 1892, 283, 283, 283)).toEqual([283, 0, true]);
  });

  it("without a line (every other kind of start) the first sample counts, whatever it is, as before", () => {
    const e = new StartEstimate(0.9);
    e.add(1892);
    expect([e.value(), e.held, e.learned]).toEqual([1.892, 0, true]);
  });

  /** plays and pauses of a video that has played already, each resume taking `ms`; how far off the plan each began and what was corrected */
  const resumes = (r: ReturnType<typeof opened>, ms: number[]) =>
    ms.map((start) => {
      r.w.pass(1500);
      r.player.h.start = start;
      const now = r.w.clock.now;
      const before = r.player.jumps.length;
      r.engine.play();
      const planned = Math.round(r.published.at(-1)!.at - now);
      r.w.pass(6000);
      r.engine.pause();
      return [planned, r.player.jumps.length - before];
    });
  const played = () => {
    const r = opened();
    r.engine.play();
    r.w.pass(3000);
    r.engine.pause();
    return r;
  };

  it("in the engine: after 1892 ms the next plays start the room as before it, and the other phone hears `not learned`", () => {
    const r = played();
    // 1892 ms late itself: this phone is moved once, by its drift correction. The next ones need nothing
    expect(resumes(r, [1892, 283, 288, 293])).toEqual([
      [250, 1],
      [250, 0],
      [283, 0],
      [288, 0],
    ]);
    const note = (i: number) => r.published.filter((s) => s.playing)[i].start;
    expect(note(2)).toEqual({ ver: SYNC_V2.version, kind: "resume", lead: 250, learned: false });
    expect(note(3)).toEqual({ ver: SYNC_V2.version, kind: "resume", lead: 283, learned: true });
    // what it was before: the first sample alone planned the next play, 1.6 s too far ahead
    const e = new StartEstimate(SYNC_V2.prior.resume);
    e.add(1892);
    expect(e.value()).toBe(1.892);
  });

  it("in the engine: the line is 1250 ms, and only a resume has one: a first load and a start soon after a seek count at once, however slow", () => {
    const second = (first: number) => {
      const r = played();
      return resumes(r, [first, 283])[1][0];
    };
    expect([second(1200), second(1250), second(1260), second(1300)]).toEqual([1200, 1250, 250, 250]);
    const slow = opened({ habits: { first: 2400 } });
    slow.engine.play();
    slow.w.pass(6000);
    expect(slow.v2()).toMatchObject({ held: 0, samples: { cold: 1 }, leads: { cold: 2.4 } });
    const sought = played();
    sought.w.pass(3000);
    sought.engine.seekTo(100);
    sought.w.pass(400);
    sought.player.h.start = 2000;
    sought.engine.play();
    sought.w.pass(6000);
    expect(sought.v2()).toMatchObject({ held: 0, samples: { afterSeek: 1, resume: 0 }, leads: { afterSeek: 2 } });
  });

  it("the reading and the JSON say how many are held back; the other phone's plan replaces this one's as long as none counts", () => {
    const r = played();
    resumes(r, [1892]);
    expect(r.v2()).toMatchObject({ held: 1, samples: { resume: 1 }, leads: { resume: 0.25 }, prior: SYNC_V2.prior });
    const v = r.debug.toJSON().v2!;
    expect(v).toMatchObject({ held: 1, samples: { resume: 1 }, leadsMs: { resume: 250 } });
    // the priors are this revision's constants, whatever has been learned
    const priors = { cold: 1300, coldAgain: 800, resume: 250, resumeSeek: 750, afterSeek: 900 };
    expect(v.priorsMs).toEqual(priors);
    const slow = opened({ habits: { first: 1800 } });
    slow.engine.play();
    slow.w.pass(3000);
    slow.engine.pause();
    resumes(slow, [400]);
    expect(slow.v2()).toMatchObject({ leads: { cold: 1.8, resume: 0.4 }, prior: SYNC_V2.prior });
    expect(slow.debug.toJSON().v2!).toMatchObject({ leadsMs: { cold: 1800, resume: 400 }, priorsMs: priors });
    // the sender plays already, for five seconds: this phone joins with what it knows, which is nothing that counts
    const { now } = r.w.clock;
    r.w.pass(1500);
    const start: StartNote = { ver: SYNC_V2.version, kind: "resume", lead: 400, learned: true, began: now + 1500 };
    r.engine.applyRemote(other(r.w, { playing: true, pos: 50, at: now + 1500, start }));
    expect(r.v2().last).toMatchObject({ kind: "resumeSeek", lead: 0.75 });
    expect(r.v2().last!.miss).toBeCloseTo(r.v2().starts.at(-1)!.t! - 50 - 0.4, 6);
  });
});

describe("R8: every command says why, and what YouTube said about autoplay", () => {
  it("each place that commands the player gives its own reason", () => {
    const w = world();
    const r = phone(w);
    /** what `act` made the engine tell the player, up to `ms` later */
    const told = (act: () => void, ms = 0) => {
      r.calls();
      act();
      w.pass(ms);
      return r.calls();
    };
    const room = (p: Partial<PlaybackState>) => () => void r.engine.applyRemote(other(w, p));

    // a new player, the room's place and the room's video
    room({ pos: 33.7 })();
    expect(told(() => r.engine.attach(r.player), 3000)).toEqual([["cue 33.70", "attach:stand"]]);
    expect(told(room({ videoId: OTHER, pos: 12 }), 3000)).toEqual([["cue 12.00", "room:load"]]);
    // our own buttons
    expect(told(() => r.engine.load(VID, 5), 3000)).toEqual([["cue 5.00", "own:load"]]);
    expect(told(() => r.engine.seekTo(20), 3000)).toEqual([["cue 20.00", "own:seek"]]);
    expect(told(() => r.engine.play(), 1200)).toEqual([
      ["seek 20.00", "own:place"],
      ["play", "own:start"],
    ]);
    w.pass(5000);
    expect(told(() => r.engine.seekTo(40), 3000)).toEqual([[expect.stringMatching(/^seek 40\./), "own:seek"]]);
    expect(told(() => r.engine.pause(), 3000)).toEqual([["pause", "own:stop"]]);
    expect(told(() => r.engine.seekTo(60), 3000)).toEqual([["seek 60.00", "own:seek"]]);
    expect(told(() => r.engine.play(), 3000)).toEqual([["play", "own:start"]]);
    // the other phone
    expect(told(room({ pos: 62, playing: false }), 3000)).toEqual([
      ["pause", "room:stop"],
      ["seek 62.00", "room:stand"],
    ]);
    expect(told(room({ pos: 80 }), 3000)).toEqual([["seek 80.00", "room:stand"]]);
    expect(told(room({ pos: 80, playing: true }), 3000)).toEqual([["play", "room:start"]]);
    expect(told(room({ pos: 90, playing: true }), 3000)).toEqual([[expect.stringMatching(/^seek 90\./), "room:follow"]]);
    room({ pos: 95 })();
    w.pass(3000);
    expect(told(room({ pos: 100, playing: true }))).toEqual([
      ["seek 100.75", "room:place"],
      ["play", "room:start"],
    ]);
    w.pass(5000);
    // the page comes back
    r.page.hidden = true;
    r.player.pause();
    w.pass(4000);
    r.page.hidden = false;
    expect(told(() => r.engine.resync())).toEqual([
      [expect.stringMatching(/^seek /), "return:place"],
      ["play", "return:start"],
    ]);
    w.pass(5000);
    // the 250 ms check: drift; a start that did not come; a player that moves or stands elsewhere while the room is paused; another video
    r.player.h.reseek = 2400;
    r.player.move(r.player.currentTime() - 1.2); // a stall: 1.2 s back is no scrub, but too far off
    expect(told(() => {}, 5000)).toEqual([[expect.stringMatching(/^seek /), "tick:drift"]]);
    r.player.h.reseek = 300;
    w.pass(5000);
    room({ pos: 200 })();
    w.pass(3000);
    r.player.play = () => void r.player.log.push("refused");
    expect(told(room({ pos: 200, playing: true }), 1500)).toEqual([
      ["play", "room:start"],
      [expect.stringMatching(/^seek /), "tick:retry"],
      ["play", "tick:retry"],
    ]);
    w.pass(3000);
    expect(r.engine.snapshot().needsTap).toBe(true);
    // the user's tap
    delete (r.player as Partial<Tube>).play;
    expect(told(() => r.engine.unlock())).toEqual([
      [expect.stringMatching(/^seek /), "tap:place"],
      ["play", "tap:start"],
    ]);
    w.pass(3000);
    // YouTube's own play button while the engine waits for a tap: back onto the room's timeline
    r.player.play = () => void r.player.log.push("refused");
    room({ pos: 300 })();
    w.pass(3000);
    room({ pos: 300, playing: true })();
    w.pass(5000);
    expect(r.engine.snapshot().needsTap).toBe(true);
    delete (r.player as Partial<Tube>).play;
    expect(told(() => r.player.play(), 1000)).toEqual([[expect.stringMatching(/^seek 30\d/), "player:rejoin"]]);
    w.pass(3000);
    room({ pos: 310 })();
    w.pass(3000);
    r.player.move(312);
    r.player.log.length = 0;
    expect(told(() => {}, 500)).toEqual([]); // 2 s in one step is the user's scrub: published, nothing to command
    expect(r.published.at(-1)).toMatchObject({ playing: false, pos: 312 });
  });

  it("the 250 ms check says so too: a player that plays, stands elsewhere or shows another video while the room is paused", () => {
    const paused = () => {
      const r = opened({}, 0);
      r.engine.play();
      r.w.pass(3000);
      r.engine.pause();
      r.w.pass(3000);
      r.calls();
      return r;
    };
    const plays = paused();
    plays.player.tell = () => {}; // it moves without a word (no Play of the user's)
    plays.player.play();
    plays.w.pass(500);
    expect(plays.calls()).toEqual([["pause", "tick:stop"]]);
    const stands = paused();
    const at = stands.engine.shared!.pos;
    stands.player.move(at + 1.2); // too little for a scrub
    stands.w.pass(500);
    expect(stands.calls()).toEqual([[`seek ${at.toFixed(2)}`, "tick:stand"]]);
    const shows = paused();
    shows.player.id = OTHER;
    shows.w.pass(250);
    expect(shows.calls()).toEqual([[`cue ${shows.engine.shared!.pos.toFixed(2)}`, "tick:load"]]);
    const tapped = paused();
    tapped.player.id = OTHER;
    tapped.engine.unlock();
    expect(tapped.calls()).toEqual([[`cue ${tapped.engine.shared!.pos.toFixed(2)}`, "tap:load"]]);
  });

  it("when the page comes back the 250 ms check may be first: it starts the video; only a start that was given and did not come is tried again", () => {
    /** the video plays, the phone stops it with the page away for a minute; back again, the page still asks the room for its state */
    const back = (told = true) => {
      const r = opened();
      if (!told) r.player.tell = () => {}; // YouTube never says PLAYING: the check itself has seen it
      r.engine.play();
      r.w.pass(5000);
      r.page.hidden = true;
      r.engine.onHidden();
      r.player.pause();
      r.w.pass(60_000);
      r.calls();
      r.page.hidden = false;
      return r;
    };
    for (const told of [true, false]) {
      const r = back(told);
      r.w.pass(300);
      expect(r.calls(), `${told}`).toEqual([
        [expect.stringMatching(/^seek 6\d\./), "tick:place"],
        ["play", "tick:start"],
      ]);
      r.engine.resync();
      r.w.pass(3000);
      expect(r.player.state(), `${told}`).toBe(PS.PLAYING);
    }
    // the first start does not come: the next one is a retry
    const refused = back();
    refused.player.play = () => void refused.player.log.push("refused");
    refused.w.pass(3000);
    expect(refused.calls().filter(([cmd]) => cmd === "play")).toEqual([
      ["play", "tick:start"],
      ["play", "tick:retry"],
    ]);
    // a start that was stopped, or was for the video before, is none for this one: the player could not take the room's play
    for (const before of ["pause", "load"] as const) {
      const r = opened({ habits: { first: 3000 } });
      r.engine.play();
      r.w.pass(500);
      if (before === "pause") r.engine.pause();
      else r.engine.applyRemote(other(r.w, { videoId: OTHER, pos: 12, at: r.w.clock.now + 1400 }));
      r.w.pass(3000);
      expect([r.player.log.at(-1), r.player.began]).toEqual([before === "pause" ? "pause" : "load:12.00:cue", null]);
      r.player.ready = () => false;
      r.engine.applyRemote(other(r.w, { videoId: r.player.id!, playing: true, pos: 12, at: r.w.clock.now + 1300, start: COLD }));
      r.w.pass(1000);
      r.calls();
      r.player.ready = () => true;
      r.w.pass(300);
      expect(r.calls().map(([, why]) => why), before).toEqual(before === "pause" ? ["tick:place", "tick:start"] : ["tick:start"]);
    }
  });

  it("a tap in a paused room only places the video, and says so", () => {
    const r = opened({}, 33.7);
    r.engine.unlock();
    expect(r.calls()).toEqual([["seek 33.70", "tap:stand"]]);
  });

  it("two phones: the move onto the sender's measured start says `align`", () => {
    const w = world();
    const a = phone(w, { habits: { first: 1300 } });
    const b = phone(w, { habits: { first: 2000, start: 700 }, device: "dev-b", slot: "zumra", phase: 125 });
    a.wire.state = (s) => w.later(() => b.engine.applyRemote(structuredClone(s)), 45);
    b.wire.state = (s) => w.later(() => a.engine.applyRemote(structuredClone(s)), 45);
    for (const p of [a, b]) p.engine.attach(p.player);
    a.engine.load(OTHER, 0);
    w.pass(3000);
    for (const p of [a, b]) p.calls();
    a.engine.play();
    w.pass(8000);
    expect(a.calls()).toEqual([["play", "own:start"]]);
    expect(b.calls()).toEqual([
      ["play", "room:start"],
      [expect.stringMatching(/^seek /), "tick:align"],
    ]);
  });

  /** a pseudo-random session on one phone; `cause`: which call of the engine's is running now */
  function session(seed: number, engine: Partial<EngineOptions>) {
    let x = seed;
    const rnd = () => {
      x = (x * 1_103_515_245 + 12_345) % 2_147_483_648;
      return x / 2_147_483_648;
    };
    const w = world();
    const r = phone(w, { engine, habits: { first: 400 + rnd() * 3500, start: 100 + rnd() * 900, stale: rnd() < 0.5 ? 200 : 0 } });
    let cause = "";
    let given = false;
    const during = (name: string, fn: () => void) => {
      const outer = cause;
      cause = name;
      fn();
      cause = outer;
    };
    const wrap = (name: "tick" | "attach" | "resync" | "applyRemote" | "play" | "pause" | "seekTo" | "load" | "unlock" | "onPlayerState", as: string) => {
      const fn = r.engine[name].bind(r.engine) as (...a: unknown[]) => unknown;
      (r.engine as unknown as Record<string, unknown>)[name] = (...a: unknown[]) => {
        let out: unknown;
        if (name === "attach") given = false; // nothing was tried on a new player
        during(as, () => (out = fn(...a)));
        return out;
      };
    };
    for (const [name, as] of [
      ["tick", "tick"],
      ["attach", "attach"],
      ["resync", "return"],
      ["applyRemote", "room"],
      ["play", "own"],
      ["pause", "own"],
      ["seekTo", "own"],
      ["load", "own"],
      ["unlock", "tap"],
      ["onPlayerState", "player"],
    ] as const)
      wrap(name, as);
    /** `given`: this player had been told to play, and had neither played nor been stopped since */
    const calls: { cmd: string; why: CallReason | undefined; cause: string; given: boolean }[] = [];
    const count = r.events.length;
    const push = r.events.push.bind(r.events);
    r.events.push = (...es: TraceEvent[]) => {
      for (const e of es) {
        if (e.type === "state" && e.state === PS.PLAYING) given = false;
        if (e.type !== "call") continue;
        calls.push({ cmd: e.cmd, why: e.why, cause, given });
        if (e.cmd !== "seek") given = e.cmd === "play" || e.cmd === "load";
      }
      return push(...es);
    };
    expect(count).toBe(0);
    r.engine.applyRemote(other(w, { videoId: rnd() < 0.5 ? VID : OTHER, pos: rnd() < 0.5 ? 0 : 50 }), "db");
    r.engine.attach(r.player);
    const place = () => (rnd() < 0.3 ? 0 : rnd() * 500);
    const acts: (() => void)[] = [
      () => r.engine.play(),
      () => r.engine.play(),
      () => r.engine.pause(),
      () => r.engine.seekTo(place()),
      () => r.engine.load(rnd() < 0.5 ? VID : OTHER, place()),
      () => r.engine.unlock(),
      () => r.engine.resync(),
      () => r.engine.attach(new Proxy(r.player, {})),
      () => r.engine.applyRemote(other(w, { videoId: r.engine.shared!.videoId, playing: rnd() < 0.6, pos: place(), at: w.clock.now + 200 })),
      () => r.engine.applyRemote(other(w, { videoId: rnd() < 0.5 ? VID : OTHER, playing: rnd() < 0.6, pos: place(), at: w.clock.now + 200 })),
      () => r.player.move(place()),
      () => r.player.pause(),
      () => void (rnd() < 0.3 && (r.player.id = r.player.id === VID ? OTHER : VID)), // YouTube shows another video by itself
      () => void (r.player.h.refuse = rnd() < 0.5 ? "event" : null),
      () => r.engine.onAutoplayBlocked(),
      () => {
        // the page goes away (the phone stops its video) or comes back
        r.page.hidden = rnd() < 0.5;
        r.debug.onPage(r.page.hidden);
        if (!r.page.hidden) return;
        r.engine.onHidden();
        r.player.pause();
      },
    ];
    for (let i = 0; i < 40; i++) {
      acts[Math.floor(rnd() * acts.length)]();
      w.pass([20, 300, 1300, 4000][Math.floor(rnd() * 4)]);
    }
    return { ...r, calls };
  }
  const AIMS: Record<string, string[]> = {
    load: ["load"],
    cue: ["load", "stand", "seek"],
    play: ["start", "retry"],
    pause: ["stop"],
    seek: ["place", "seek", "follow", "stand", "retry", "drift", "align", "rejoin"],
  };

  it("300 random sessions: no command without a reason, the reason names what really made the engine act, and the JSON has them all", () => {
    const seen = new Set<string>();
    let commands = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const r = session(seed, {});
      commands += r.calls.length;
      for (const c of r.calls) {
        const [cause, aim] = (c.why ?? "none:none").split(":");
        expect(cause, `${seed} ${c.cmd} ${c.why}`).toBe(c.cause);
        expect(AIMS[c.cmd], `${seed} ${c.cmd} ${c.why}`).toContain(aim);
        // the 250 ms check: a retry is one; what was not tried before is a start like any other
        if (cause === "tick" && ["place", "start", "retry"].includes(aim)) expect(aim === "retry", `${seed} ${c.cmd} ${c.why}`).toBe(c.given);
        seen.add(c.why!);
      }
      const log = r.debug.toJSON().v2!.log;
      const listed = log.filter((x) => x.why);
      expect(listed.map((x) => x.why), `${seed}`).toEqual(r.calls.map((c) => c.why));
      expect(r.debug.toJSON().v2!.stepsDropped, `${seed}`).toBe(0);
      expect(listed.length, `${seed}`).toBeGreaterThan(0);
      expect(log.filter((x) => !x.why).every((x) => /^(onAutoplayBlocked|PAGE_HIDDEN|PAGE_VISIBLE)$/.test(x.what)), `${seed}`).toBe(true);
      // and each row's steps have it on every command, on nothing else
      for (const row of r.debug.toJSON().rows)
        for (const s of row.steps) expect(s.why !== undefined, `${seed} ${s.what}`).toBe(/(Video(ById)?|seekTo)$/.test(s.what));
    }
    expect(commands).toBeGreaterThan(5000);
    // every kind of reason came up, except the one that needs a second phone
    for (const why of ["own:load", "own:place", "own:start", "own:seek", "own:stop", "tap:load", "tap:place", "tap:start", "tap:stand", "player:rejoin", "tick:retry", "tick:drift", "tick:place", "tick:start"])
      expect(seen, why).toContain(why);
    for (const by of ["room", "attach", "return", "tick"])
      for (const aim of ["load", "stop", "stand"]) expect(seen, `${by}:${aim}`).toContain(`${by}:${aim}`);
    for (const by of ["room", "attach", "return"])
      for (const aim of ["place", "start", "follow"]) expect(seen, `${by}:${aim}`).toContain(`${by}:${aim}`);
  });

  it("the default modes say nothing of it: no reason, no event, no page change, in the trace or in the JSON", () => {
    for (const engine of [{ syncV2: false }, { syncV2: undefined }, { syncV2: false, startComp: false }])
      for (let seed = 1; seed <= 20; seed++) {
        const r = session(seed, engine);
        expect(r.calls.length).toBeGreaterThan(0);
        expect(r.events.some((e) => "why" in e || e.type === "blocked")).toBe(false);
        const text = JSON.stringify(r.debug.toJSON());
        expect(text).not.toMatch(/"why"|onAutoplayBlocked|PAGE_|"v2"/);
      }
  });

  it("onAutoplayBlocked is recorded, with how long after playVideo it came; none is never read as `allowed`", () => {
    const blocked = opened({ habits: { refuse: "event" } });
    blocked.engine.play();
    blocked.w.pass(500);
    const v = blocked.debug.toJSON().v2!;
    expect(v.autoplay).toEqual({
      blockedEvents: 1,
      verdict: "blocked",
      note: "onAutoplayBlocked olayının gelmemesi, otomatik oynatmanın engellenmediğini kanıtlamaz. Sayaç son “Temizle”den beri gelenleri sayar.",
    });
    expect(v.starts.at(-1)).toMatchObject({ kind: "cold", from: { state: "CUED", t: 0 }, seekTo: null, blockedMs: 300, end: null });
    expect(v.log.map((x) => [x.what, x.why])).toEqual([
      ["playVideo", "own:start"],
      ["onAutoplayBlocked", undefined],
    ]);
    // said twice for one start: the first counts
    blocked.engine.onAutoplayBlocked();
    expect(blocked.debug.toJSON().v2!).toMatchObject({ autoplay: { blockedEvents: 2 } });
    expect(blocked.debug.toJSON().v2!.starts.at(-1)!.blockedMs).toBe(300);
    // also in the play's own row, between the states
    expect(blocked.debug.toJSON().rows.at(-1)!.steps.slice(0, 5).map((x) => x.what)).toEqual([
      "playVideo",
      "UNSTARTED",
      "BUFFERING",
      "UNSTARTED",
      "onAutoplayBlocked",
    ]);
    // with where the player and the room were just then
    const joins = opened({ habits: { refuse: "event" } }, 33.7);
    joins.engine.applyRemote(other(joins.w, { playing: true, pos: 33.7, at: joins.w.clock.now - 2000 }));
    joins.w.pass(400);
    expect(joins.debug.toJSON().v2!.log.at(-1)).toMatchObject({ what: "onAutoplayBlocked", t: null, cur: 37, room: 36 });

    // refused without a word, or never refused: the same `unknown`
    for (const refuse of ["silent", "stuck", null] as const) {
      const r = opened({ habits: { refuse } });
      r.engine.play();
      r.w.pass(5000);
      expect(r.debug.toJSON().v2!.autoplay, `${refuse}`).toMatchObject({ blockedEvents: 0, verdict: "unknown" });
      expect(r.debug.toJSON().v2!.starts.at(-1)!.blockedMs, `${refuse}`).toBeNull();
    }
  });

  it("an event that comes after the start has ended is counted, but is not put down to that start", () => {
    const r = opened({ habits: { first: 700 } });
    r.engine.play();
    r.w.pass(1500);
    expect(r.v2().starts.at(-1)).toMatchObject({ end: "playing", blocked: null });
    r.engine.onAutoplayBlocked();
    expect(r.v2().starts.at(-1)).toMatchObject({ end: "playing", blocked: null });
    expect(r.debug.toJSON().v2!).toMatchObject({ autoplay: { blockedEvents: 1, verdict: "blocked" } });
    expect(r.debug.toJSON().v2!.starts.at(-1)!.blockedMs).toBeNull();
  });

  it("a cleared log counts anew: the events before it are not in the next measurement", () => {
    const r = opened({ habits: { refuse: "event" } });
    r.engine.play();
    r.w.pass(500);
    expect(r.debug.getSnapshot().blocked).toBe(1);
    r.debug.clear();
    expect(r.debug.getSnapshot().blocked).toBe(0);
    expect(r.debug.toJSON().v2!).toMatchObject({ autoplay: { blockedEvents: 0, verdict: "unknown" }, log: [] });
    r.engine.onAutoplayBlocked();
    expect(r.debug.getSnapshot().blocked).toBe(1);
    expect(r.debug.toJSON().v2!.autoplay).toMatchObject({ blockedEvents: 1, verdict: "blocked" });
    // the default modes have no such reading at all
    const plain = opened({ engine: { syncV2: false } });
    plain.engine.onAutoplayBlocked();
    plain.engine.play();
    expect("blocked" in plain.debug.getSnapshot()).toBe(false);
  });

  it("page changes and YouTube's events take no place from the commands and states in a row", () => {
    const steps = (extra: boolean) => {
      const r = opened();
      r.engine.play();
      for (let i = 0; i < 14; i++) {
        if (extra) for (const away of [true, false]) r.debug.onPage(away);
        if (extra) r.engine.onAutoplayBlocked();
        r.player.move(20 + i); // YouTube's bar: two states each
        r.w.pass(350);
      }
      return r.debug.toJSON().rows.at(-1)!.steps.map((x) => x.what);
    };
    const [without, withIt] = [steps(false), steps(true)];
    const events = /^(onAutoplayBlocked|PAGE_HIDDEN|PAGE_VISIBLE)$/;
    expect(without.length).toBe(24);
    expect(withIt.filter((x) => !events.test(x))).toEqual(without);
    expect(withIt.filter((x) => events.test(x)).length).toBeGreaterThan(20);
  });

  it("the event changes nothing the engine does: the same commands, states and question, with and without it", () => {
    const run = (told: boolean) => {
      const r = opened({ habits: { refuse: "silent" } });
      const say = () => told && r.engine.onAutoplayBlocked();
      const seen: unknown[] = [];
      const note = () => seen.push([r.player.log.length, r.engine.snapshot(), r.published.length]);
      r.engine.play();
      for (let i = 0; i < 40; i++) {
        r.w.pass(200);
        if (i % 3 === 1) say();
        note();
      }
      r.player.h.refuse = null;
      r.engine.unlock();
      say();
      for (let i = 0; i < 20; i++) {
        r.w.pass(200);
        if (i % 5 === 0) say();
        note();
      }
      return { seen, log: r.player.log, published: r.published, blocked: r.debug.getSnapshot().blocked };
    };
    const [without, withIt] = [run(false), run(true)];
    expect([without.blocked, withIt.blocked]).toEqual([0, 18]);
    expect({ ...withIt, blocked: 0 }).toEqual(without);
  });

  it("the page's absence stands between the commands; a new measurement starts empty", () => {
    const r = opened();
    r.engine.play();
    r.w.pass(400);
    r.debug.onPage(true);
    r.w.pass(300);
    r.debug.onPage(false);
    const log = r.debug.toJSON().v2!.log;
    expect(log.map((x) => x.what)).toEqual(["playVideo", "PAGE_HIDDEN", "PAGE_VISIBLE"]);
    expect(log[2].srv - log[1].srv).toBe(300);
    expect(log.map((x) => x.ms - log[0].ms)).toEqual([0, 400, 700]);
    expect(log[0].ms).toBe(Math.round(r.w.clock.now - EPOCH + 10_000 - 700)); // the phone's own clock, not the room's
    // with where the player and the room were: 0.5 s of the video had played, the room is 2 s on
    const far = opened({ habits: { first: 1500 } });
    far.engine.applyRemote(other(far.w, { playing: true, pos: 33.7, at: far.w.clock.now }));
    expect(far.player.log[0]).toMatch(/^load|^seek/);
    far.w.pass(2000);
    far.debug.onPage(true);
    const { cur, room } = far.debug.toJSON().v2!.log.at(-1)!;
    expect([cur, room]).toEqual([far.player.currentTime(), 35.7]);
    expect(cur).toBeGreaterThan(35);
    expect(cur).not.toBe(room);
    expect(r.debug.getSnapshot().rows[0].steps.map((x) => x.what)).toContain("PAGE_HIDDEN");
    r.debug.clear();
    expect(r.debug.toJSON().v2!.log).toEqual([]);
  });

  it("the log keeps the newest 400 steps, and the JSON says how many no longer fitted", () => {
    const r = opened();
    r.engine.play();
    r.w.pass(3000);
    const count = () => r.events.filter((e) => e.type === "call" || e.type === "state").length;
    while (count() < 520) {
      r.engine.pause();
      r.w.pass(500);
      r.engine.play();
      r.w.pass(1000);
    }
    const v = r.debug.toJSON().v2!;
    expect(v.stepsDropped).toBe(count() - 400);
    const calls = r.events.flatMap((e) => (e.type === "call" ? [e.why] : []));
    expect(v.log.length).toBeGreaterThan(100);
    expect(v.log.map((x) => x.why)).toEqual(calls.slice(-v.log.length));
    r.debug.clear();
    expect(r.debug.toJSON().v2!).toMatchObject({ stepsDropped: 0, log: [] });
  });

  it("the log has the commands no row lists: a correction long after the last play", () => {
    const r = opened();
    r.engine.play();
    r.w.pass(40_000);
    r.player.h.reseek = 1300;
    r.player.move(r.player.currentTime() - 1); // a stall, too short a way for a scrub
    r.player.h.reseek = 300;
    r.w.pass(4000);
    const j = r.debug.toJSON();
    expect(j.rows.flatMap((x) => x.steps).map((x) => x.why).filter(Boolean)).toEqual(["own:start"]);
    expect(j.v2!.log.map((x) => x.why)).toEqual(["own:start", "tick:drift"]);
  });
});
