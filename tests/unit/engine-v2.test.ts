import { describe, expect, it } from "vitest";
import {
  PS,
  SYNC_V2,
  SeekWindow,
  StartEstimate,
  SyncEngine,
  median,
  planStart,
  type EngineOptions,
  type PlaybackState,
  type PlayerAdapter,
  type StartLeads,
  type StartNote,
  type TraceEvent,
} from "../../src/lib/sync/engine";

/** Minimal player: state is set by the test, commands are logged (as in engine-latency.test.ts). */
class P implements PlayerAdapter {
  st: number = PS.UNSTARTED;
  t = 0;
  id: string | null = null;
  log: string[] = [];
  ready() {
    return true;
  }
  loadVideo(id: string, start: number, autoplay: boolean) {
    this.log.push(`load:${start.toFixed(2)}:${autoplay ? "auto" : "cue"}`);
    this.id = id;
    this.t = start;
    this.st = autoplay ? PS.PLAYING : PS.CUED;
  }
  play() {
    this.log.push("play");
    this.st = PS.PLAYING;
  }
  pause() {
    this.log.push("pause");
    if (this.st === PS.PLAYING || this.st === PS.BUFFERING) this.st = PS.PAUSED;
  }
  seek(t: number) {
    this.log.push(`seek:${t.toFixed(2)}`);
    this.t = t;
  }
  currentTime() {
    return this.t;
  }
  duration() {
    return 600;
  }
  state() {
    return this.st;
  }
  videoId() {
    return this.id;
  }
}

/**
 * As the page sees YouTube's player: after a seek on a paused or buffering player its time still
 * shows the old position until the new one has loaded (`loaded()`) or the player changes state.
 */
class LateP extends P {
  private to: number | null = null;
  seek(t: number) {
    if (this.st !== PS.PAUSED && this.st !== PS.BUFFERING) return super.seek(t);
    this.log.push(`seek:${t.toFixed(2)}`);
    this.to = t;
  }
  play() {
    this.loaded();
    super.play();
  }
  loaded() {
    if (this.to !== null) this.t = this.to;
    this.to = null;
  }
}

/** ... and it answers playVideo later (`starts()`), as the iframe does: until `loaded()` the old time shows then too */
class SlowP extends LateP {
  play() {
    this.log.push("play");
  }
}

const VID = "dQw4w9WgXcQ";
const NOW = 1_700_000_000_000;

function rig<T extends P = P>(extra: Partial<EngineOptions> = {}, player: T = new P() as T) {
  const clock = { wall: NOW, mono: 10_000 };
  const timers: { at: number; fn: () => void }[] = [];
  const published: PlaybackState[] = [];
  /** R5: our own play sent again with its measured start (broadcast only) */
  const announced: PlaybackState[] = [];
  let n = 0;
  let remotes = 0;
  const engine = new SyncEngine({
    device: "dev-a",
    slot: "yigit",
    now: () => clock.wall,
    mono: () => clock.mono,
    newId: () => `a-${++n}`,
    publish: (s) => published.push(s),
    announce: (s) => announced.push(s),
    schedule: (fn: () => void, ms: number) => timers.push({ at: clock.mono + ms, fn }),
    ...extra,
  } as EngineOptions);
  const step = (ms: number) => {
    clock.mono += ms;
    clock.wall += ms;
    if (player.st === PS.PLAYING) player.t += ms / 1000;
  };
  /** advance time, firing scheduled timers on time (no ticks) */
  const pass = (ms: number) => {
    const end = clock.mono + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers[0];
      if (!next || next.at > end) break;
      timers.shift();
      step(next.at - clock.mono);
      next.fn();
    }
    step(end - clock.mono);
  };
  /** advance time with the 250 ms tick */
  const run = (ms: number) => {
    for (let i = 0; i < ms / 250; i++) {
      pass(250);
      engine.tick();
    }
  };
  /** a state made on the other phone; ids are deterministic so two rigs can be compared */
  const remote = (p: Partial<PlaybackState>): PlaybackState => ({
    videoId: VID,
    playing: false,
    pos: 0,
    at: clock.wall,
    eventId: `r-${++remotes}`,
    by: "zumra",
    device: "dev-b",
    ...p,
  });
  engine.attach(player);
  return { clock, engine, player, published, announced, pass, run, remote };
}

type Rig = ReturnType<typeof rig>;

/** a room that was paused at 7 s on a video both have played before */
function pausedRoom<T extends P = P>(extra: Partial<EngineOptions> = {}, player?: T) {
  const r = rig<T>(extra, player);
  r.engine.applyRemote(r.remote({ pos: 7, playing: false }));
  r.player.st = PS.PAUSED;
  r.run(3000);
  r.player.log.length = 0;
  return r;
}

const v2of = (r: Rig) => r.engine.debugInfo().v2!;

const LEADS: StartLeads = { cold: 0.8, resume: 0.25, resumeSeek: 0.75, afterSeek: 0.9 };

/** the room started playing from 10 s at NOW (overridable) */
const room = (p: Partial<PlaybackState> = {}): PlaybackState => ({
  videoId: VID,
  playing: true,
  pos: 10,
  at: NOW,
  eventId: "e1",
  by: "yigit",
  device: "dev-a",
  ...p,
});

const plan = (st: number, t: number, s: PlaybackState, extra: Partial<Parameters<typeof planStart>[0]> = {}) =>
  planStart({ st, t, s, now: NOW, duration: 600, lead: LEADS, threshold: SYNC_V2.startThreshold, ...extra });

describe("v2 settings", () => {
  it("the prototype's constants: revision 4, a 300 ms threshold, w = 0 (no wait), priors from the iPhone measurements", () => {
    expect(SYNC_V2).toEqual({
      version: 4,
      startThreshold: 0.3,
      prior: { cold: 1.3, resume: 0.25, resumeSeek: 0.75, afterSeek: 0.9 },
      samples: 5,
      maxLead: 2.5,
    });
  });
});

describe("H2: planStart (the threshold and the prediction)", () => {
  it("a paused player that would start within 300 ms of the room is just started", () => {
    // the room started at 10 s just now: after a 250 ms start it is at 10.25 s; the player shows 10 s
    expect(plan(PS.PAUSED, 10, room())).toEqual({ kind: "resume", seekTo: null, miss: expect.closeTo(-0.25, 9) });
  });

  it("the threshold: 299 ms is left alone, 301 ms is seeked, on both sides; exactly 300 ms is within it", () => {
    // where the room is when the player would show PLAYING: 10.25 s
    expect(plan(PS.PAUSED, 9.951, room())).toEqual({ kind: "resume", seekTo: null, miss: expect.closeTo(-0.299, 9) });
    expect(plan(PS.PAUSED, 9.949, room())).toEqual({
      kind: "resumeSeek",
      seekTo: expect.closeTo(10.75, 9),
      miss: expect.closeTo(-0.301, 9),
    });
    expect(plan(PS.PAUSED, 10.549, room())).toEqual({ kind: "resume", seekTo: null, miss: expect.closeTo(0.299, 9) });
    expect(plan(PS.PAUSED, 10.551, room())).toEqual({
      kind: "resumeSeek",
      seekTo: expect.closeTo(10.75, 9),
      miss: expect.closeTo(0.301, 9),
    });
    // 9.95 - 10.25 is -0.3000000000000007 in floating point: still the threshold
    expect(plan(PS.PAUSED, 9.95, room()).kind).toBe("resume");
    expect(plan(PS.PAUSED, 10.55, room()).kind).toBe("resume");
    // the threshold is the caller's: 0.2 s makes the same 250 ms miss a seek
    expect(plan(PS.PAUSED, 10, room(), { threshold: 0.2 }).kind).toBe("resumeSeek");
  });

  it("a v2 sender's future `at` holds the room's timeline until then", () => {
    // the sender started the room 250 ms after its send, and the state arrived 100 ms later:
    // the room starts in 150 ms, so after our 250 ms start it is at 10.1 s
    expect(plan(PS.PAUSED, 10, room({ at: NOW + 150 }))).toEqual({ kind: "resume", seekTo: null, miss: expect.closeTo(-0.1, 9) });
    // the room starts after our start would: it still shows 10 s then
    expect(plan(PS.PAUSED, 10, room({ at: NOW + 400 }))).toEqual({ kind: "resume", seekTo: null, miss: 0 });
  });

  it("a late state is predicted from its age: 200 ms old + 250 ms start = 450 ms off, sent where the room is after a seek's start", () => {
    expect(plan(PS.PAUSED, 10, room({ at: NOW - 200 }))).toEqual({
      kind: "resumeSeek",
      seekTo: expect.closeTo(10.95, 9),
      miss: expect.closeTo(-0.45, 9),
    });
  });

  it("predicts with the learned latencies", () => {
    // a slow phone (500 ms resumes) misses by 500 ms: seek, aimed at its 1.2 s seek start
    expect(plan(PS.PAUSED, 10, room(), { lead: { cold: 0.8, resume: 0.5, resumeSeek: 1.2, afterSeek: 0.9 } })).toEqual({
      kind: "resumeSeek",
      seekTo: expect.closeTo(11.2, 9),
      miss: expect.closeTo(-0.5, 9),
    });
    // a fast one (100 ms) is within the threshold
    expect(plan(PS.PAUSED, 10, room(), { lead: { ...LEADS, resume: 0.1 } })).toEqual({
      kind: "resume",
      seekTo: null,
      miss: expect.closeTo(-0.1, 9),
    });
  });

  it("a cued, ended or unstarted player is always placed, its cold start ahead", () => {
    for (const st of [PS.CUED, PS.ENDED, PS.UNSTARTED]) {
      expect(plan(st, 0, room())).toEqual({ kind: "cold", seekTo: expect.closeTo(10.8, 9), miss: null });
    }
  });

  it("positions stop 0.25 s before the end, like the engine's target (not when the duration is unknown)", () => {
    expect(plan(PS.CUED, 0, room(), { duration: 10.5 })).toEqual({ kind: "cold", seekTo: 10.25, miss: null });
    expect(plan(PS.PAUSED, 9, room(), { duration: 10.5 })).toEqual({ kind: "resumeSeek", seekTo: 10.25, miss: -1.25 });
    expect(plan(PS.CUED, 0, room(), { duration: 0 })).toEqual({ kind: "cold", seekTo: expect.closeTo(10.8, 9), miss: null });
  });
});

describe("H1: our own Play in v2", () => {
  it("a plain resume is not seeked: the room's timeline starts when this player is expected to start", () => {
    const r = pausedRoom({ syncV2: true });
    const now = r.clock.wall;
    r.engine.play();
    expect(r.player.log).toEqual(["play"]);
    expect(r.published.at(-1)).toMatchObject({ playing: true, pos: 7, at: now + 250 });
    expect(v2of(r).last).toEqual({ by: "own", kind: "resume", seekTo: null, miss: null, lead: 0.25 });
  });

  it("the default engine (P4) still seeks ahead and starts the room at the press", () => {
    const r = pausedRoom();
    const now = r.clock.wall;
    r.engine.play();
    expect(r.player.log).toEqual(["seek:7.15", "play"]);
    expect(r.published.at(-1)).toMatchObject({ playing: true, pos: 7, at: now });
  });

  it("a cold player and a replay from the end are still placed, the room starting after that kind of start", () => {
    const cold = pausedRoom({ syncV2: true });
    cold.player.st = PS.CUED;
    const now = cold.clock.wall;
    cold.engine.play();
    expect(cold.player.log).toEqual(["seek:7.00", "play"]);
    expect(cold.published.at(-1)).toMatchObject({ pos: 7, at: now + 1300 });
    expect(v2of(cold).last).toEqual({ by: "own", kind: "cold", seekTo: 7, miss: null, lead: 1.3 });

    const end = pausedRoom({ syncV2: true });
    end.player.t = 599.8; // paused at the very end: Play starts it again from 0
    end.engine.play();
    expect(end.player.log).toEqual(["seek:0.00", "play"]);
    expect(end.published.at(-1)).toMatchObject({ pos: 0, at: end.clock.wall + 750 });
    expect(v2of(end).last).toMatchObject({ by: "own", kind: "resumeSeek", seekTo: 0 });
  });

  it("a player that already moves is just told to play, the room starting now (nothing to time)", () => {
    const r = pausedRoom({ syncV2: true });
    r.player.st = PS.BUFFERING;
    r.engine.play();
    expect(r.player.log).toEqual(["play"]);
    expect(r.published.at(-1)).toMatchObject({ playing: true, at: r.clock.wall });
    expect(v2of(r).last).toBeNull();
  });

  it("uses the learned resume latency, capped at SYNC_V2.maxLead", () => {
    const r = pausedRoom({ syncV2: true });
    r.engine.play();
    r.pass(400);
    r.engine.onPlayerState(PS.PLAYING); // this phone resumes in 400 ms
    r.engine.pause();
    r.run(1000);
    r.engine.play();
    expect(r.published.at(-1)!.at).toBe(r.clock.wall + 400);
    expect(r.player.log.filter((x) => x.startsWith("seek:"))).toEqual([]);
  });

  it("the trace tells the measurements how far ahead the room was started (v2 only)", () => {
    const events: TraceEvent[] = [];
    const r = pausedRoom({ syncV2: true, trace: (e) => events.push(e) });
    events.length = 0;
    r.engine.play();
    expect(events.find((e) => e.type === "sent")).toMatchObject({ type: "sent", kind: "play", origin: "app", lead: 250 });

    const plain: TraceEvent[] = [];
    const d = pausedRoom({ trace: (e) => plain.push(e) });
    plain.length = 0;
    d.engine.play();
    expect(Object.keys(plain.find((e) => e.type === "sent")!)).not.toContain("lead");
  });
});

describe("H2: the other phone's play in v2", () => {
  it("a player that would start within 300 ms is just started: no seek", () => {
    const r = pausedRoom({ syncV2: true });
    // a v2 sender started the room 250 ms after its send; it arrived 100 ms later
    r.engine.applyRemote(r.remote({ pos: 7, playing: true, at: r.clock.wall + 150 }));
    expect(r.player.log).toEqual(["play"]);
    expect(v2of(r).last).toEqual({ by: "remote", kind: "resume", seekTo: null, miss: expect.closeTo(-0.1, 9), lead: 0.25 });
  });

  it("a player that would start 400 ms off is seeked to where the room is after a seek's start", () => {
    const r = pausedRoom({ syncV2: true });
    r.player.t = 7.5; // this phone stopped half a second later
    r.engine.applyRemote(r.remote({ pos: 7, playing: true, at: r.clock.wall + 150 }));
    // without a seek: 7.5 against 7.1 (+400 ms > 300 ms) -> to 7 + (750 - 150) ms
    expect(r.player.log).toEqual(["seek:7.60", "play"]);
    expect(v2of(r).last).toEqual({
      by: "remote",
      kind: "resumeSeek",
      seekTo: expect.closeTo(7.6, 9),
      miss: expect.closeTo(0.4, 9),
      lead: 0.75,
    });
  });

  it("a cued player is placed its cold start ahead", () => {
    const r = pausedRoom({ syncV2: true });
    r.player.st = PS.CUED;
    r.engine.applyRemote(r.remote({ pos: 7, playing: true }));
    expect(r.player.log).toEqual(["seek:8.30", "play"]);
    expect(v2of(r).last).toMatchObject({ by: "remote", kind: "cold", seekTo: expect.closeTo(8.3, 9), miss: null });
  });

  it("P4 is not used in v2 (no seek to target + startLead), and the default engine still uses it", () => {
    const r = pausedRoom({ syncV2: true });
    r.engine.applyRemote(r.remote({ pos: 7, playing: true }));
    expect(r.player.log).toEqual(["play"]); // a 250 ms miss: within the threshold
    expect(r.engine.debugInfo()).toMatchObject({ startComp: false, startLead: 0.15 });

    const d = pausedRoom();
    d.engine.applyRemote(d.remote({ pos: 7, playing: true }));
    expect(d.player.log).toEqual(["seek:7.15", "play"]);
  });

  it("a moving player, the drift correction and P5 behave exactly as in the default engine", () => {
    const script = (r: Rig) => {
      r.engine.applyRemote(r.remote({ pos: 0, playing: true }));
      r.engine.onPlayerState(PS.PLAYING);
      r.run(3000);
      r.player.t -= 0.3; // left alone
      r.run(2000);
      r.player.t -= 1.2; // corrected once, ahead by the rebuffer
      r.run(1500);
      r.engine.onPlayerState(PS.PLAYING);
      r.engine.applyRemote(r.remote({ pos: 30, playing: true })); // a seek while playing
      r.run(2000);
      r.engine.onPlayerState(PS.PLAYING);
      r.engine.applyRemote(r.remote({ pos: r.player.t - 0.2, playing: false })); // P5
      r.run(2000);
      const info = r.engine.debugInfo();
      return { log: r.player.log, published: r.published, corrections: info.corrections, seekLead: info.seekLead, t: r.player.t };
    };
    const v2 = script(rig({ syncV2: true }));
    const def = script(rig());
    expect(def.corrections).toBe(1);
    expect(def.log.filter((x) => x.startsWith("seek:")).length).toBeGreaterThanOrEqual(3);
    expect(v2).toEqual(def);
  });
});

describe("H3: start latencies learned apart", () => {
  it("each kind learns only from its own starts; the others keep their priors", () => {
    const r = pausedRoom({ syncV2: true });
    // our resume shows PLAYING after 300 ms
    r.engine.play();
    r.pass(300);
    r.engine.onPlayerState(PS.PLAYING);
    expect(v2of(r)).toMatchObject({ leads: { cold: 1.3, resume: 0.3, resumeSeek: 0.75 }, samples: { cold: 0, resume: 1, resumeSeek: 0 } });

    // the room pauses; this phone ends up 0.8 s off; the room's play needs a seek: 900 ms
    r.engine.applyRemote(r.remote({ pos: r.player.t, playing: false }));
    r.player.t += 0.8;
    r.engine.applyRemote(r.remote({ pos: r.player.t - 0.8, playing: true }));
    expect(r.player.log.at(-2)).toMatch(/^seek:/);
    r.pass(900);
    r.engine.onPlayerState(PS.PLAYING);
    expect(v2of(r)).toMatchObject({ leads: { cold: 1.3, resume: 0.3, resumeSeek: 0.9 }, samples: { cold: 0, resume: 1, resumeSeek: 1 } });

    // a cued player: a cold start of 1.2 s
    r.engine.applyRemote(r.remote({ pos: 20, playing: false }));
    r.player.st = PS.CUED;
    r.engine.applyRemote(r.remote({ pos: 20, playing: true }));
    r.pass(1200);
    r.engine.onPlayerState(PS.PLAYING);
    expect(v2of(r)).toMatchObject({ leads: { cold: 1.2, resume: 0.3, resumeSeek: 0.9 }, samples: { cold: 1, resume: 1, resumeSeek: 1 } });
  });

  it("the median of the newest five: one outlier cannot move it, old samples drop out, implausible ones are ignored", () => {
    const e = new StartEstimate(0.25);
    expect([e.value(), e.count]).toEqual([0.25, 0]);
    for (const ms of [300, 310, 2400, 290, 305]) e.add(ms);
    expect(e.value()).toBeCloseTo(0.305, 9); // the 2.4 s stall is one of five
    for (const ms of [500, 500, 500]) e.add(ms); // the phone got slower: the newest five decide
    expect([e.value(), e.count]).toEqual([0.5, 5]);
    for (const ms of [15, 20, 2500, 2600, Number.NaN]) e.add(ms);
    expect([e.value(), e.count]).toEqual([0.5, 5]);
    const two = new StartEstimate(0.25);
    two.add(200);
    two.add(400);
    expect(two.value()).toBeCloseTo(0.3, 9);
    expect([median([]), median([3, 1, 2]), median([4, 1, 3, 2])]).toEqual([null, 2, 2.5]);
  });

  it("a start that was cancelled, seeked or retried teaches nothing", () => {
    const none = { cold: 0, resume: 0, resumeSeek: 0, afterSeek: 0 };
    // the room's pause arrives before the player started
    const a = pausedRoom({ syncV2: true });
    a.engine.applyRemote(a.remote({ pos: 7, playing: true }));
    a.engine.applyRemote(a.remote({ pos: 7, playing: false }));
    a.pass(500);
    a.engine.onPlayerState(PS.PLAYING);
    expect(v2of(a).samples).toEqual(none);

    // our own seek while our start buffers
    const b = pausedRoom({ syncV2: true });
    b.engine.play();
    b.engine.seekTo(100);
    b.pass(400);
    b.engine.onPlayerState(PS.PLAYING);
    expect(v2of(b).samples).toEqual(none);

    // autoplay refused: the tick retries the start
    const c = pausedRoom({ syncV2: true });
    c.engine.applyRemote(c.remote({ pos: 7, playing: true }));
    c.player.st = PS.PAUSED;
    c.run(1500);
    expect(c.player.log.filter((x) => x === "play")).toHaveLength(2);
    c.engine.onPlayerState(PS.PLAYING);
    expect(v2of(c).samples).toEqual(none);

    // a new video loads
    const d = pausedRoom({ syncV2: true });
    d.engine.applyRemote(d.remote({ pos: 7, playing: true }));
    d.engine.applyRemote(d.remote({ videoId: "abcdefghijk", pos: 0, playing: true }));
    d.pass(800);
    d.engine.onPlayerState(PS.PLAYING);
    expect(v2of(d).samples).toEqual(none);
  });

  it("nor does a start that our pause, a seek while it buffers, the user's tap or a new player ended", () => {
    const none = { cold: 0, resume: 0, resumeSeek: 0, afterSeek: 0 };
    // our own pause before the player started; later YouTube's own play starts it
    const a = pausedRoom({ syncV2: true });
    a.engine.play();
    a.pass(100);
    a.engine.pause();
    a.pass(700);
    a.player.st = PS.PLAYING;
    a.engine.onPlayerState(PS.PLAYING);
    expect(v2of(a).samples).toEqual(none);

    // the room moves on while our start buffers: that seek's rebuffer is not a start
    const b = pausedRoom({ syncV2: true });
    b.engine.play();
    b.player.st = PS.BUFFERING;
    b.engine.applyRemote(b.remote({ pos: 60, playing: true, at: b.clock.wall + 300 }));
    expect(b.player.log.at(-1)).toBe("seek:60.25"); // seekPlaying, ahead by the rebuffer
    b.pass(300);
    b.player.st = PS.PLAYING;
    b.engine.onPlayerState(PS.PLAYING);
    expect(v2of(b).samples).toEqual(none);

    // the user's tap (unlock) seeks and plays again: not the start that was timed
    const c = pausedRoom({ syncV2: true });
    c.engine.applyRemote(c.remote({ pos: 7, playing: true }));
    c.pass(200);
    c.engine.unlock();
    c.pass(100);
    c.engine.onPlayerState(PS.PLAYING);
    expect(v2of(c).samples).toEqual(none);

    // the page rebuilt the player while a start was pending; the new one already plays
    const d = pausedRoom({ syncV2: true });
    d.engine.applyRemote(d.remote({ pos: 7, playing: true }));
    d.engine.detach();
    const fresh = new P();
    fresh.id = VID;
    fresh.st = PS.PLAYING;
    fresh.t = 7;
    d.engine.attach(fresh);
    expect(fresh.log).toEqual([]); // on the timeline: nothing to do
    d.pass(300);
    d.engine.onPlayerState(PS.PLAYING);
    expect(v2of(d).samples).toEqual(none);
  });
});

describe("the default start is unchanged", () => {
  /** our own and the other phone's actions, with ticks and the player's reports */
  const script = (r: Rig) => {
    r.engine.applyRemote(r.remote({ pos: 7, playing: false }));
    r.player.st = PS.PAUSED;
    r.run(1000);
    r.engine.play();
    r.pass(300);
    r.engine.onPlayerState(PS.PLAYING);
    r.run(2000);
    r.engine.pause();
    r.run(1000);
    r.engine.applyRemote(r.remote({ pos: 12, playing: true, at: r.clock.wall - 120 }));
    r.pass(250);
    r.engine.onPlayerState(PS.PLAYING);
    r.run(2000);
    r.engine.seekTo(40);
    r.pass(200);
    r.engine.onPlayerState(PS.PLAYING);
    r.run(2000);
    r.engine.applyRemote(r.remote({ pos: 50, playing: false }));
    r.run(1000);
    r.player.st = PS.CUED;
    r.engine.play();
    r.pass(700);
    r.engine.onPlayerState(PS.PLAYING);
    r.run(1000);
    return { log: [...r.player.log], published: r.published, info: r.engine.debugInfo() };
  };

  it("syncV2 left out or false: the same commands, room states and readings; no v2 reading", () => {
    const def = script(rig());
    const off = script(rig({ syncV2: false }));
    expect(off).toEqual(def);
    expect("v2" in def.info).toBe(false);
    expect(def.info.startComp).toBe(true);
    // P4 learned from its own starts and seeked ahead on the resumes
    expect(def.info.startLead).not.toBe(0.15);
    expect(def.log).toContain("seek:7.15");
  });

  it("the same script in v2 differs exactly where the prototype acts", () => {
    const def = script(rig());
    const v2 = script(rig({ syncV2: true }));
    expect(v2.log).not.toContain("seek:7.15"); // our resume: no seek
    expect(v2.published[0].at - def.published[0].at).toBe(250); // the room started after our start
    // our resume, the room's play from 12 s (this player stood at our pause: a seek) and the cued start
    expect(v2.info.v2).toMatchObject({ version: 4, threshold: 0.3, samples: { cold: 1, resume: 1, resumeSeek: 1 } });
  });
});

describe("R1: the start after a seek is learned apart", () => {
  const nothing = { cold: 0, resume: 0, resumeSeek: 0, afterSeek: 0 };

  it("seek -> wait -> play: a start as fast as a resume teaches resume; the window stays shut", () => {
    const r = pausedRoom({ syncV2: true });
    r.engine.seekTo(40); // our own seek in the paused room
    expect(r.player.log).toEqual(["seek:40.00"]);
    expect(v2of(r).seek).toEqual({ type: "app", by: "yigit", sinceMs: 0, dist: 33 });
    r.run(2000);
    expect(v2of(r).seek).toMatchObject({ type: "app", sinceMs: 2000 });
    const now = r.clock.wall;
    r.engine.play();
    expect(r.player.log).toEqual(["seek:40.00", "play"]); // H1: no seek of its own
    expect(r.published.at(-1)).toMatchObject({ playing: true, pos: 40, at: now + 250 });
    r.pass(280);
    r.engine.onPlayerState(PS.PLAYING);
    const v = v2of(r);
    expect(v.samples).toEqual({ ...nothing, resume: 1 });
    expect(v.leads).toEqual({ cold: 1.3, resume: 0.28, resumeSeek: 0.75, afterSeek: 0.9 });
    expect(v.window).toEqual({ ms: 0, obs: [{ gapMs: 2000, slow: false }] });
    expect(v.seek).toBeNull(); // it played: the seek's load is over
    expect(v.starts).toEqual([
      {
        at: now,
        by: "own",
        eventId: r.published.at(-1)!.eventId,
        kind: "resume",
        st: PS.PAUSED,
        t: 40,
        seekTo: null,
        seek: { type: "app", by: "yigit", sinceMs: 2000, dist: 33 },
        windowMs: 0,
        lead: 0.25,
        resume: 0.25,
        ms: 280,
        slow: false,
        pool: "resume",
        end: "playing",
        blocked: null,
        sender: null,
        late: null,
        off: null,
        aligned: null,
        stop: null,
        left: null,
        agreed: null,
        retries: [],
        shown: null,
        skipped: null,
        readings: [
          { ms: 0, loaded: null, tickDelay: null },
          { ms: 280, loaded: null, tickDelay: null },
        ],
      },
    ]);
  });

  it("seek -> immediate play: 903 ms teaches afterSeek, never resume; the window opens just past it", () => {
    const r = pausedRoom({ syncV2: true });
    r.engine.seekTo(40);
    r.pass(100);
    r.engine.play(); // nothing learned yet: planned as a resume
    expect(v2of(r).last).toEqual({ by: "own", kind: "resume", seekTo: null, miss: null, lead: 0.25 });
    r.pass(903); // the iPhone's 903 ms
    r.engine.onPlayerState(PS.PLAYING);
    const v = v2of(r);
    expect(v.samples).toEqual({ ...nothing, afterSeek: 1 });
    expect(v.leads).toEqual({ cold: 1.3, resume: 0.25, resumeSeek: 0.75, afterSeek: 0.903 });
    expect(v.window).toEqual({ ms: 101, obs: [{ gapMs: 100, slow: true }] });
    expect(v.starts.at(-1)).toMatchObject({
      kind: "resume",
      seek: { type: "app", sinceMs: 100 },
      resume: 0.25,
      ms: 903,
      slow: true,
      pool: "afterSeek",
      end: "playing",
    });
  });

  it("the slow line is the H2 threshold over the resume latency then: 550 ms is a resume, 551 ms is slow", () => {
    const at = (ms: number) => {
      const r = pausedRoom({ syncV2: true });
      r.engine.seekTo(40);
      r.pass(100);
      r.engine.play();
      r.pass(ms);
      r.engine.onPlayerState(PS.PLAYING);
      return v2of(r).starts.at(-1)!;
    };
    expect(at(550)).toMatchObject({ slow: false, pool: "resume" });
    expect(at(551)).toMatchObject({ slow: true, pool: "afterSeek" });
    // a start with no seek before it is a resume whatever it takes
    const r = pausedRoom({ syncV2: true });
    r.engine.play();
    r.pass(903);
    r.engine.onPlayerState(PS.PLAYING);
    expect(v2of(r).starts.at(-1)).toMatchObject({ seek: null, slow: null, pool: "resume" });
    expect(v2of(r).window).toEqual({ ms: 0, obs: [] });
  });

  it("the slow line is over the resume latency learned by then, not the prior; a start time no pool takes teaches the window nothing", () => {
    /** a plain resume learned at 400 ms, then a seek and Play 100 ms later, the start taking `ms` */
    const after400 = (ms: number) => {
      const r = pausedRoom({ syncV2: true });
      r.engine.play();
      r.pass(400);
      r.engine.onPlayerState(PS.PLAYING);
      r.engine.pause();
      r.engine.seekTo(40);
      r.pass(100);
      r.engine.play();
      r.pass(ms);
      r.engine.onPlayerState(PS.PLAYING);
      return v2of(r);
    };
    // 650 ms is 250 ms slower than this phone's resume (400 ms): a resume, though 400 ms slower than the prior
    const fine = after400(650);
    expect(fine.starts.at(-1)).toMatchObject({ kind: "resume", seek: { type: "app", sinceMs: 100 }, resume: 0.4, ms: 650, slow: false, pool: "resume" });
    expect(fine.samples).toEqual({ ...nothing, resume: 2 });
    expect(fine.window).toEqual({ ms: 0, obs: [{ gapMs: 100, slow: false }] });
    const slow = after400(701);
    expect(slow.starts.at(-1)).toMatchObject({ resume: 0.4, ms: 701, slow: true, pool: "afterSeek" });
    expect(slow.samples).toEqual({ ...nothing, resume: 1, afterSeek: 1 });
    expect(slow.window).toEqual({ ms: 101, obs: [{ gapMs: 100, slow: true }] });

    // 3 s and 15 ms are no start times (as in P3/P4): recorded as they went, but no pool and no window learns them
    for (const ms of [3000, 15]) {
      const r = pausedRoom({ syncV2: true });
      r.engine.seekTo(40);
      r.pass(100);
      r.engine.play();
      r.pass(ms);
      r.engine.onPlayerState(PS.PLAYING);
      const v = v2of(r);
      expect(v.starts.at(-1)).toMatchObject({ kind: "resume", seek: { type: "app", sinceMs: 100 }, ms, slow: ms === 3000, pool: null, end: "playing" });
      expect(v.samples).toEqual(nothing);
      expect(v.window).toEqual({ ms: 0, obs: [] });
      expect(v.leads.afterSeek).toBe(0.9); // so afterSeek is never planned without a sample
    }
  });

  it("the learned window predicts: soon after a seek our Play starts the room the afterSeek latency ahead, later a plain resume", () => {
    const r = pausedRoom({ syncV2: true });
    r.engine.seekTo(40);
    r.pass(100);
    r.engine.play();
    r.pass(903);
    r.engine.onPlayerState(PS.PLAYING); // the window is 101 ms
    r.engine.pause();
    r.run(1000);

    r.engine.seekTo(60);
    r.pass(50);
    r.player.log.length = 0;
    let now = r.clock.wall;
    r.engine.play(); // 50 ms after the seek: inside the window
    expect(r.player.log).toEqual(["play"]);
    expect(r.published.at(-1)).toMatchObject({ playing: true, pos: 60, at: now + 903 });
    expect(v2of(r).last).toEqual({ by: "own", kind: "afterSeek", seekTo: null, miss: null, lead: 0.903 });
    expect(v2of(r).starts.at(-1)).toMatchObject({ kind: "afterSeek", windowMs: 101, lead: 0.903, seek: { sinceMs: 50 } });
    r.pass(950);
    r.engine.onPlayerState(PS.PLAYING);
    expect(v2of(r)).toMatchObject({ samples: { resume: 0, afterSeek: 2 }, window: { ms: 101 } });
    expect(v2of(r).leads.afterSeek).toBeCloseTo(0.9265, 9);
    r.engine.pause();
    r.run(1000);

    r.engine.seekTo(80);
    r.run(2000);
    now = r.clock.wall;
    r.engine.play(); // two seconds after the seek: outside the window
    expect(v2of(r).last).toEqual({ by: "own", kind: "resume", seekTo: null, miss: null, lead: 0.25 });
    expect(r.published.at(-1)!.at).toBe(now + 250);
    r.pass(260);
    r.engine.onPlayerState(PS.PLAYING);
    // the slow starts at 100 and 50 ms, the fine one at 2 s: the boundary halfway between
    expect(v2of(r).window).toEqual({
      ms: 1050,
      obs: [
        { gapMs: 100, slow: true },
        { gapMs: 50, slow: true },
        { gapMs: 2000, slow: false },
      ],
    });
    expect(v2of(r).samples).toEqual({ ...nothing, resume: 1, afterSeek: 2 });
    expect(v2of(r).starts.map((x) => [x.kind, x.pool])).toEqual([
      ["resume", "afterSeek"],
      ["afterSeek", "afterSeek"],
      ["resume", "resume"],
    ]);
  });

  it("SeekWindow: the boundary that sorts the newest starts best; contradicting starts close it", () => {
    const w = new SeekWindow();
    expect([w.value(), w.observations]).toEqual([0, []]);
    w.observe(2000, false);
    expect(w.value()).toBe(0); // a start 2 s after a seek was fine: nothing is expected to be slow
    w.observe(100, true);
    expect(w.value()).toBe(1050); // halfway between the slow one and the fine one
    expect(w.observations).toEqual([
      { gapMs: 2000, slow: false },
      { gapMs: 100, slow: true },
    ]);
    // only slow ones: just past the latest
    const s = new SeekWindow();
    s.observe(300, true);
    s.observe(700, true);
    expect(s.value()).toBe(701);
    // a slow start later than a fine one: either boundary gets one wrong, the smaller (0) wins
    const c = new SeekWindow();
    c.observe(2000, true);
    c.observe(100, false);
    expect(c.value()).toBe(0);
    // slow late, fine early, the newest five: closed
    const n = new SeekWindow();
    for (const g of [100, 200, 300]) n.observe(g, true);
    expect(n.value()).toBe(301);
    for (const g of [3000, 3000, 3000]) n.observe(g, false);
    expect(n.value()).toBe(1650); // the 100 ms start dropped out: 200 and 300 slow, 3000 fine
    n.observe(3000, false);
    n.observe(3000, false);
    expect([n.value(), n.observations.length]).toEqual([0, 5]); // only fine ones left
    // the same time twice is one candidate; a tie still goes to the smaller window
    const t = new SeekWindow();
    t.observe(500, true);
    t.observe(500, false);
    expect(t.value()).toBe(0);
    // nonsense is ignored
    const z = new SeekWindow();
    for (const g of [-1, Number.NaN, Number.POSITIVE_INFINITY]) z.observe(g, true);
    expect(z.observations).toEqual([]);
    z.observe(0, true);
    expect(z.value()).toBe(1);
  });

  it("the other phone's seek is a real seek here too; P5's own alignment is not", () => {
    const r = pausedRoom({ syncV2: true });
    r.engine.applyRemote(r.remote({ pos: 7, playing: true }));
    r.pass(250);
    r.engine.onPlayerState(PS.PLAYING);
    r.run(1000);
    r.player.t += 0.3; // this phone runs 0.3 s ahead when the room pauses: P5 moves it back
    r.player.log.length = 0;
    r.engine.applyRemote(r.remote({ pos: r.player.t - 0.3, playing: false }));
    expect(r.player.log).toEqual(["pause", expect.stringMatching(/^seek:/)]);
    expect(v2of(r).seek).toBeNull();

    const from = r.player.t;
    r.engine.applyRemote(r.remote({ pos: 30, playing: false })); // the other phone's seek in the paused room
    expect(r.player.log.at(-1)).toBe("seek:30.00");
    expect(v2of(r).seek).toEqual({ type: "room", by: "zumra", sinceMs: 0, dist: 30 - from });

    // that phone's play comes 100 ms later; it started the room 250 ms after sending, and the way took 40 ms
    r.pass(100);
    r.engine.applyRemote(r.remote({ pos: 30, playing: true, at: r.clock.wall + 210 }));
    expect(v2of(r).last).toEqual({ by: "remote", kind: "resume", seekTo: null, miss: expect.closeTo(-0.04, 9), lead: 0.25 });
    r.pass(903);
    r.engine.onPlayerState(PS.PLAYING);
    expect(v2of(r).starts.at(-1)).toMatchObject({
      by: "remote",
      kind: "resume",
      seek: { type: "room", by: "zumra", sinceMs: 100 },
      ms: 903,
      slow: true,
      pool: "afterSeek",
    });
    expect(v2of(r).window.ms).toBe(101);
  });

  it("the other phone's play soon after a seek is predicted with the afterSeek latency (H2)", () => {
    /** a room taught a 903 ms start after a seek; then the other phone's seek and, `gap` ms later, its play started `ahead` ms on */
    const after = (gap: number, ahead: number) => {
      const r = pausedRoom({ syncV2: true });
      r.engine.applyRemote(r.remote({ pos: 30, playing: false }));
      r.pass(100);
      r.engine.applyRemote(r.remote({ pos: 30, playing: true, at: r.clock.wall + 210 }));
      r.pass(903);
      r.engine.onPlayerState(PS.PLAYING); // window 101 ms
      r.engine.applyRemote(r.remote({ pos: 40, playing: false }));
      r.run(1000);
      r.engine.applyRemote(r.remote({ pos: 60, playing: false }));
      r.pass(gap);
      r.player.log.length = 0;
      r.engine.applyRemote(r.remote({ pos: 60, playing: true, at: r.clock.wall + ahead }));
      return r;
    };
    // that phone expected it too (started the room 903 ms on, 40 ms ago): within 300 ms, no seek
    const both = after(50, 863);
    expect(both.player.log).toEqual(["play"]);
    expect(v2of(both).last).toEqual({ by: "remote", kind: "afterSeek", seekTo: null, miss: expect.closeTo(-0.04, 9), lead: 0.903 });
    // it did not (250 ms on): a slow start here would be 693 ms late, so it is sent ahead first
    const only = after(50, 210);
    expect(only.player.log).toEqual(["seek:60.54", "play"]);
    expect(v2of(only).last).toEqual({
      by: "remote",
      kind: "resumeSeek",
      seekTo: expect.closeTo(60.54, 9),
      miss: expect.closeTo(-0.693, 9),
      lead: 0.75,
    });
    // outside the window: a plain resume
    const late = after(500, 210);
    expect(late.player.log).toEqual(["play"]);
    expect(v2of(late).last).toMatchObject({ kind: "resume", seekTo: null, lead: 0.25 });
  });

  it("a scrub on YouTube's controls counts, when the tick saw it and when our Play came first (R2)", () => {
    const seen = pausedRoom({ syncV2: true });
    seen.player.t = 37; // scrubbed while paused
    seen.run(250);
    expect(seen.published.at(-1)).toMatchObject({ pos: 37, playing: false });
    expect(v2of(seen).seek).toEqual({ type: "youtube", by: "yigit", sinceMs: 0, dist: 30 });
    seen.pass(100);
    seen.engine.play();
    expect(v2of(seen).starts.at(-1)).toMatchObject({ kind: "resume", seek: { type: "youtube", sinceMs: 100, dist: 30 } });

    const first = pausedRoom({ syncV2: true });
    first.player.t = 37; // scrubbed, and Play pressed before the next 250 ms tick
    first.engine.play();
    expect(first.player.log).toEqual(["play"]);
    expect(first.published.at(-1)).toMatchObject({ playing: true, pos: 37 }); // the room plays from where it stands, as before
    expect(v2of(first).starts.at(-1)).toMatchObject({ kind: "resume", seek: { type: "youtube", by: "yigit", sinceMs: 0, dist: 30 } });
    first.pass(903);
    first.engine.onPlayerState(PS.PLAYING);
    expect(v2of(first).starts.at(-1)).toMatchObject({ slow: true, pool: "afterSeek" });
  });

  it("R2: our Play no longer compares the player with itself: a paused player starts where it stands; only a replay moves it", () => {
    for (const off of [0, 0.06, 0.5, 1.0, 1.4]) {
      const r = pausedRoom({ syncV2: true });
      r.player.t = 7 + off; // off the paused room by less than a scrub: not a seek
      r.engine.play();
      expect(r.player.log).toEqual(["play"]);
      expect(r.published.at(-1)!.pos).toBeCloseTo(7 + off, 9);
      expect(v2of(r).starts.at(-1)).toMatchObject({ kind: "resume", seekTo: null, seek: null });
    }
    const far = pausedRoom({ syncV2: true });
    far.player.t = 8.6; // more than TUNING.seekAway (1.5 s) away: a scrub the tick has not seen
    far.engine.play();
    expect(far.player.log).toEqual(["play"]);
    expect(v2of(far).starts.at(-1)).toMatchObject({ kind: "resume", seekTo: null, seek: { type: "youtube", dist: expect.closeTo(1.6, 9) } });
    // a replay from the end is the one paused start that is sent somewhere (to 0) and timed as a seek's start
    const end = pausedRoom({ syncV2: true });
    end.player.t = 599.8;
    end.engine.play();
    expect(end.player.log).toEqual(["seek:0.00", "play"]);
    expect(v2of(end).starts.at(-1)).toMatchObject({ kind: "resumeSeek", seekTo: 0, seek: null });
    // the end is the last half second, in both modes
    for (const extra of [{ syncV2: true }, {}]) {
      const from = [599.4, 599.6].map((t) => {
        const r = pausedRoom(extra);
        r.player.t = t;
        r.engine.play();
        return r.published.at(-1)!.pos;
      });
      expect(from).toEqual([599.4, 0]);
      // a player that already moves there is not sent anywhere: the ticks bring it to the room
      const moves = pausedRoom(extra);
      moves.player.st = PS.BUFFERING;
      moves.player.t = 599.8;
      moves.engine.play();
      expect(moves.player.log).toEqual(["play"]);
      expect(moves.published.at(-1)!.pos).toBe(0);
    }
  });

  it("a seek is remembered per player until it plays: a new video or a new player forgets it; enforcing and seeks while playing do not count", () => {
    const video = pausedRoom({ syncV2: true });
    video.engine.seekTo(40);
    video.engine.applyRemote(video.remote({ videoId: "abcdefghijk", pos: 0, playing: false }));
    expect(v2of(video).seek).toBeNull();
    const own = pausedRoom({ syncV2: true });
    own.engine.seekTo(40);
    own.engine.load("abcdefghijk");
    expect(v2of(own).seek).toBeNull();
    // the other phone changes the video and goes back before this player has changed it: no seek in the paused room
    const back = pausedRoom({ syncV2: true });
    back.engine.applyRemote(back.remote({ videoId: "abcdefghijk", pos: 0, playing: false }));
    back.player.id = VID; // YouTube still says so
    back.player.st = PS.PAUSED;
    back.engine.applyRemote(back.remote({ pos: 40, playing: false, at: back.clock.wall + 1 }));
    expect(back.player.log).toEqual(["load:0.00:cue", "seek:40.00"]);
    expect(v2of(back).seek).toBeNull();

    const fresh = pausedRoom({ syncV2: true });
    fresh.engine.seekTo(40);
    fresh.engine.detach();
    expect(v2of(fresh).seek).toBeNull();
    fresh.engine.seekTo(50); // no player: nothing happens
    const p = new P();
    p.id = VID;
    p.st = PS.PAUSED;
    p.t = 40;
    fresh.engine.attach(p);
    expect(v2of(fresh).seek).toBeNull();

    // the tick pulls a paused player back to the room: the seek before it still counts, and the pull is not one
    const pull = pausedRoom({ syncV2: true });
    pull.engine.seekTo(40);
    pull.run(1500);
    pull.player.t = 41.2;
    pull.run(500);
    expect(pull.player.log).toEqual(["seek:40.00", "seek:40.00"]);
    expect(v2of(pull).seek).toMatchObject({ type: "app", sinceMs: 2000, dist: 33 });

    // a seek while the room plays is not remembered (that player shows PLAYING again anyway)
    const playing = pausedRoom({ syncV2: true });
    playing.engine.play();
    playing.pass(250);
    playing.engine.onPlayerState(PS.PLAYING);
    playing.engine.seekTo(100);
    expect(v2of(playing).seek).toBeNull();
  });

  it("a player attached in place of another, with no detach, forgets the seek too", () => {
    const r = pausedRoom({ syncV2: true });
    r.engine.seekTo(40);
    const q = new P();
    q.id = VID;
    q.st = PS.PAUSED;
    q.t = 40;
    r.engine.attach(q);
    expect(q.log).toEqual([]); // already where the room is: nothing to align
    expect(v2of(r).seek).toBeNull();
  });

  it("while the room plays nothing is remembered, whether the player moves or not; a paused player behind a playing room was not scrubbed (R2)", () => {
    // the window is open (101 ms): a remembered seek would make the next start an afterSeek one
    const r = pausedRoom({ syncV2: true });
    r.engine.seekTo(40);
    r.pass(100);
    r.engine.play();
    r.pass(903);
    r.engine.onPlayerState(PS.PLAYING);
    expect(v2of(r).window.ms).toBe(101);
    // a scrub on YouTube's controls while the room plays: the tick publishes it, and that is all
    r.run(1500);
    r.player.t += 30;
    r.run(250);
    expect(r.published.at(-1)).toMatchObject({ playing: true, pos: r.player.t });
    expect(v2of(r).seek).toBeNull();
    // the room plays on, this player stopped (blocked, or paused on YouTube's controls): our +10 s on it
    r.player.st = PS.PAUSED;
    r.engine.seekTo(100);
    expect(r.player.log.at(-1)).toBe("seek:100.00");
    expect(v2of(r).seek).toBeNull();
    // 3 s later the room is 3 s past the player: our Play starts from where the player stands, a resume
    r.pass(3000);
    r.engine.play();
    expect(v2of(r).seek).toBeNull();
    expect(v2of(r).starts.at(-1)).toMatchObject({ by: "own", kind: "resume", seek: null });
  });

  it("the reading is a copy: changing it changes nothing the engine learned or recorded", () => {
    const r = pausedRoom({ syncV2: true });
    r.engine.seekTo(40);
    r.pass(100);
    r.engine.play();
    r.pass(903);
    r.engine.onPlayerState(PS.PLAYING);
    const before = structuredClone(v2of(r));
    const v = v2of(r);
    v.window.obs[0].slow = false;
    v.window.obs.push({ gapMs: 5, slow: false });
    v.starts[0].seek!.sinceMs = 5000;
    v.starts[0].pool = "resume";
    v.starts.push({ ...v.starts[0] });
    expect(v2of(r)).toEqual(before);
    // what the other phone told, too (R5)
    r.engine.applyRemote(r.remote({ pos: 50, playing: false, at: r.clock.wall + 900 }));
    r.player.st = PS.PAUSED;
    r.engine.applyRemote(r.remote({ pos: 50, playing: true, at: r.clock.wall + 1000, start: { ver: 4, kind: "resume", lead: 250, learned: false } }));
    v2of(r).starts.at(-1)!.sender!.lead = 5;
    expect(v2of(r).starts.at(-1)!.sender).toEqual({ kind: "resume", lead: 250, learned: false });
  });

  it("R3: each start is recorded with how it ended; only one that showed PLAYING teaches", () => {
    const r = pausedRoom({ syncV2: true });
    /** the other phone's next state, a little later than the last one */
    const next = (p: Partial<PlaybackState>) => {
      r.pass(10);
      r.engine.applyRemote(r.remote(p));
    };
    r.engine.play();
    r.engine.pause(); // our own pause before PLAYING
    r.pass(300);
    next({ pos: 7, playing: true });
    r.player.st = PS.PAUSED; // autoplay refused: the tick retries (before the attempts run out)
    r.run(1500);
    next({ pos: 7, playing: false });
    next({ pos: 7, playing: true });
    next({ pos: 7, playing: false }); // the room's pause
    next({ pos: 7, playing: true });
    r.player.st = PS.BUFFERING;
    next({ pos: 30, playing: true }); // a seek while it buffers
    next({ pos: 30, playing: false });
    next({ pos: 30, playing: true });
    r.engine.unlock(); // the user's tap
    next({ pos: 30, playing: false });
    next({ pos: 30, playing: true });
    next({ videoId: "abcdefghijk", pos: 0, playing: true }); // a new video
    next({ videoId: "abcdefghijk", pos: 0, playing: false });
    next({ videoId: "abcdefghijk", pos: 0, playing: true });
    r.player.st = PS.PAUSED; // not moving yet when the state is applied again: a newer start replaces it
    r.engine.resync();
    r.engine.detach();
    const v = v2of(r);
    expect(v.starts.map((x) => x.end)).toEqual(["own", "retry", "pause", "seek", "tap", "load", "restart", "detach"]);
    expect(v.starts.map((x) => x.by)).toEqual(["own", "remote", "remote", "remote", "remote", "remote", "remote", "remote"]);
    expect(v.starts.every((x) => x.ms === null && x.pool === null && x.slow === null)).toBe(true);
    expect(v.samples).toEqual(nothing);
  });

  it("keeps the newest 20 starts", () => {
    const r = pausedRoom({ syncV2: true });
    for (let i = 0; i < 25; i++) {
      r.engine.play();
      r.pass(200 + i);
      r.engine.onPlayerState(PS.PLAYING);
      r.engine.pause();
    }
    const starts = v2of(r).starts;
    expect(starts).toHaveLength(20);
    expect(starts[0].ms).toBe(205);
    expect(starts.at(-1)!.ms).toBe(224);
  });

  it("the default engine remembers no seek and records no start: the same commands and states with or without syncV2: false", () => {
    const script = (r: Rig) => {
      r.engine.applyRemote(r.remote({ pos: 7, playing: false }));
      r.player.st = PS.PAUSED;
      r.run(1000);
      r.engine.seekTo(40);
      r.pass(100);
      r.engine.play();
      r.pass(903);
      r.engine.onPlayerState(PS.PLAYING);
      r.run(1000);
      r.engine.pause();
      r.run(500);
      r.player.t = 70; // a YouTube scrub while paused
      r.run(500);
      r.engine.applyRemote(r.remote({ pos: 90, playing: false }));
      r.pass(100);
      r.engine.applyRemote(r.remote({ pos: 90, playing: true }));
      r.pass(903);
      r.engine.onPlayerState(PS.PLAYING);
      r.run(1000);
      return { log: [...r.player.log], published: r.published, info: r.engine.debugInfo() };
    };
    const def = script(rig());
    expect(script(rig({ syncV2: false }))).toEqual(def);
    expect("v2" in def.info).toBe(false);
    // P4 placed both resumes ahead by its learned start latency, as before
    expect(def.log).toContain("seek:40.15");
  });
});

describe("R5: one start for both phones", () => {
  const V2 = { syncV2: true };
  /** what a v2 phone puts on its play: a resume it expects to take 250 ms, unless said otherwise */
  const note = (p: Partial<StartNote> = {}): StartNote => ({ ver: 4, kind: "resume", lead: 250, learned: false, ...p });
  /** the same play again, with the sender's start measured `late` ms after the planned one */
  const measured = (s: PlaybackState, late: number): PlaybackState => ({ ...s, start: { ...s.start!, began: s.at + late } });
  /** as the phone that goes by it sends it back (one in another mode or version may send back what it holds: without that) */
  const heard = (s: PlaybackState): PlaybackState => ({ ...s, start: { ...s.start!, heard: true } });

  /** the player starts as YouTube's does: BUFFERING, then PLAYING `ms` after playVideo */
  function starts(r: Rig, ms: number) {
    r.player.st = PS.BUFFERING;
    r.engine.onPlayerState(PS.BUFFERING);
    r.pass(ms);
    r.player.st = PS.PLAYING;
    r.engine.onPlayerState(PS.PLAYING);
  }

  /** this phone learns, from a real play, that a start soon after a seek takes `ms`; the room is paused again */
  function learnsAfterSeek(r: Rig, ms: number) {
    r.engine.seekTo(40);
    r.pass(100);
    r.engine.play();
    starts(r, ms);
    r.run(3000);
    r.engine.pause();
    r.run(1500);
    expect(v2of(r).samples.afterSeek).toBe(1);
    r.player.log.length = 0;
    r.published.length = 0;
    r.announced.length = 0;
  }

  /** the other phone's play (40 ms on the way), started here on plan and playing for 1.5 s */
  function follows(n: Partial<StartNote> = {}) {
    const r = pausedRoom(V2);
    const play = r.remote({ pos: 7, playing: true, at: r.clock.wall + 210, start: note(n) });
    r.engine.applyRemote(play);
    starts(r, 250);
    r.run(1500);
    expect(r.player.log).toEqual(["play"]);
    return { r, play };
  }

  it("our play tells the other phone its kind of start and how far ahead the room starts", () => {
    const own = (prepare: (r: Rig) => void = () => undefined) => {
      const r = pausedRoom(V2);
      prepare(r);
      const now = r.clock.wall;
      r.engine.play();
      const s = r.published.at(-1)!;
      expect(s.at).toBe(now + s.start!.lead);
      return s.start;
    };
    // not measured on this phone yet: the priors, and it says so
    expect(own()).toEqual({ ver: 4, kind: "resume", lead: 250, learned: false });
    expect(own((r) => (r.player.st = PS.CUED))).toEqual({ ver: 4, kind: "cold", lead: 1300, learned: false });
    expect(own((r) => (r.player.t = 599.8))).toEqual({ ver: 4, kind: "resumeSeek", lead: 750, learned: false }); // a replay from 0
    const learned = own((r) => {
      learnsAfterSeek(r, 903);
      r.engine.seekTo(60);
      r.pass(50);
    });
    expect(learned).toEqual({ ver: 4, kind: "afterSeek", lead: 903, learned: true });
    // the player already moves: nothing to plan
    expect(own((r) => (r.player.st = PS.BUFFERING))).toEqual({ ver: 4, kind: null, lead: 0, learned: false });
  });

  it("a play on YouTube's own controls says so: its player already plays", () => {
    const r = pausedRoom(V2);
    starts(r, 250);
    expect(r.published).toHaveLength(1);
    expect(r.published[0]).toMatchObject({ playing: true, pos: 7, at: r.clock.wall, start: { ver: 4, kind: null, lead: 0, learned: false } });
    // PLAYING came 200 ms after the video had moved again, as YouTube may report it: the real start is measured here too
    r.player.t += 0.2;
    r.run(1000);
    expect(r.announced).toEqual([{ ...r.published[0], start: { ...r.published[0].start!, began: r.published[0].at - 200 } }]);
    // such a play has no record: the one of our own Play before it keeps what it says
    const own = pausedRoom(V2);
    own.engine.play();
    starts(own, 880);
    own.run(1500);
    own.engine.pause();
    own.run(1500);
    const [before] = v2of(own).starts;
    expect(before).toMatchObject({ by: "own", late: 630 });
    starts(own, 250);
    own.run(1500);
    expect(own.announced).toHaveLength(2);
    expect(v2of(own).starts).toEqual([before]);
  });

  it("only a v2 play carries it: no other state, nothing in the default mode", () => {
    const script = (r: Rig) => {
      r.engine.play();
      starts(r, 250);
      r.run(3000);
      r.engine.seekTo(100); // the room plays: a seek starts nothing new
      r.run(3000);
      r.engine.pause();
      r.run(1000);
      r.engine.seekTo(40);
      r.engine.load("abcdefghijk");
      return r.published.map((x) => [x.playing, "start" in x]);
    };
    expect(script(pausedRoom(V2))).toEqual([
      [true, true],
      [true, false],
      [false, false],
      [false, false],
      [false, false],
    ]);
    const plain = pausedRoom();
    expect(script(plain).some(([, start]) => start)).toBe(false);
    starts(plain, 250);
    plain.run(5000);
    expect(plain.announced).toEqual([]);
    // a play on YouTube's own controls neither
    const tap = pausedRoom();
    starts(tap, 250);
    tap.run(5000);
    expect(tap.published.map((x) => [x.playing, "start" in x])).toEqual([[true, false]]);
    expect(tap.announced).toEqual([]);
  });

  it("the receiver makes the sender's start, whatever it has learned itself", () => {
    /** the other phone's seek to 60 and, 100 ms later, its play, `lead` ms ahead and 40 ms on the way */
    const receive = (r: Rig, lead: number, start?: StartNote) => {
      r.engine.applyRemote(r.remote({ pos: 60, playing: false }));
      r.pass(100);
      r.player.log.length = 0;
      r.engine.applyRemote(r.remote({ pos: 60, playing: true, at: r.clock.wall + lead - 40, ...(start ? { start } : {}) }));
      return { log: r.player.log, last: v2of(r).last, sender: v2of(r).starts.at(-1)!.sender };
    };
    const slow = () => {
      const r = pausedRoom(V2);
      learnsAfterSeek(r, 900);
      return r;
    };
    // the sender resumes; this phone has learned slow starts after a seek: it still just resumes
    expect(receive(slow(), 250, note())).toEqual({
      log: ["play"],
      last: { by: "remote", kind: "resume", seekTo: null, miss: expect.closeTo(-0.04, 9), lead: 0.25 },
      sender: { kind: "resume", lead: 250, learned: false },
    });
    // told nothing (another version), its own learning sends it ahead of a sender that starts at once
    expect(receive(slow(), 250)).toEqual({
      log: ["seek:60.54", "play"],
      last: { by: "remote", kind: "resumeSeek", seekTo: expect.closeTo(60.54, 9), miss: expect.closeTo(-0.69, 9), lead: 0.75 },
      sender: null,
    });
    // the other way round: the sender expects 850 ms after its seek, this phone has learned nothing
    expect(receive(pausedRoom(V2), 850, note({ kind: "afterSeek", lead: 850, learned: true }))).toEqual({
      log: ["play"],
      last: { by: "remote", kind: "afterSeek", seekTo: null, miss: expect.closeTo(-0.04, 9), lead: 0.85 },
      sender: { kind: "afterSeek", lead: 850, learned: true },
    });
  });

  it("a late play: up to 300 ms is left alone, later it is sent ahead by the start its seek takes here", () => {
    const receive = (late: number, n: Partial<StartNote> = {}, t = 7) => {
      const r = pausedRoom(V2);
      r.player.t = t;
      const lead = n.lead ?? 250;
      r.engine.applyRemote(r.remote({ pos: 7, playing: true, at: r.clock.wall + lead - late, start: note(n) }));
      return r.player.log;
    };
    expect(receive(300)).toEqual(["play"]);
    expect(receive(301)).toEqual(["seek:7.80", "play"]); // 750 ms for its own seek, 51 ms after the room's start
    expect(receive(301, { kind: "afterSeek", lead: 850 })).toEqual(["seek:7.20", "play"]);
    // a sender that was cold (its page was reloaded): the same rule, whatever its start takes
    expect(receive(300, { kind: "cold", lead: 1300 })).toEqual(["play"]);
    expect(receive(301, { kind: "cold", lead: 1300 })).toEqual(["seek:7.00", "play"]);
    const warm = pausedRoom(V2);
    warm.engine.applyRemote(warm.remote({ pos: 7, playing: true, at: warm.clock.wall + 1260, start: note({ kind: "cold", lead: 1300 }) }));
    expect(v2of(warm).last).toMatchObject({ kind: "resume", seekTo: null, lead: 1.3 }); // a plain resume on this phone, and shown as one
    // the sender had to seek too (a replay): then its latency aims this one's seek
    expect(receive(40, { kind: "resumeSeek", lead: 900 }, 599.8)).toEqual(["seek:7.04", "play"]);
  });

  it("a cued player is aimed with the sender's cold start when the sender was cold too, else with its own", () => {
    const receive = (n: Partial<StartNote>) => {
      const r = pausedRoom(V2);
      r.player.st = PS.CUED;
      r.engine.applyRemote(r.remote({ pos: 7, playing: true, at: r.clock.wall + n.lead! - 40, start: note(n) }));
      return [r.player.log, v2of(r).last!.lead];
    };
    expect(receive({ kind: "cold", lead: 1300 })).toEqual([["seek:7.04", "play"], 1.3]);
    expect(receive({ kind: "resume", lead: 250 })).toEqual([["seek:8.09", "play"], 1.3]);
    // YouTube's controls: the sender already played when it told us, so this phone's own latency counts
    expect(receive({ kind: null, lead: 0 })).toEqual([["seek:8.34", "play"], 1.3]);
  });

  it("where both phones seek (a cued video, a replay) this one's own latency aims its seek only when both have measured theirs", () => {
    /** the play of a sender whose cold start takes 1.3 s, on a phone whose own takes 1.7 s (`mine`: it has measured that) */
    const cold = (theirs: boolean, mine: boolean) => {
      const r = pausedRoom(V2);
      if (mine) {
        r.player.st = PS.CUED;
        r.engine.applyRemote(r.remote({ pos: 7, playing: true }));
        starts(r, 1700);
        r.run(3000);
        r.engine.applyRemote(r.remote({ pos: 7, playing: false }));
        r.run(1500);
        r.player.log.length = 0;
      }
      expect(v2of(r).samples.cold).toBe(mine ? 1 : 0);
      r.player.st = PS.CUED;
      r.engine.applyRemote(r.remote({ pos: 7, playing: true, at: r.clock.wall + 1300 - 40, start: note({ kind: "cold", lead: 1300, learned: theirs }) }));
      return r.player.log[0];
    };
    expect(cold(true, true)).toBe("seek:7.44"); // 1.7 s ahead of a room that starts in 1.26 s: it starts with the sender
    expect(cold(true, false)).toBe("seek:7.04"); // a new page here: the prior says nothing about this phone
    expect(cold(false, true)).toBe("seek:7.04"); // a new page there: its 1.3 s are a guess, so is any difference
    expect(cold(false, false)).toBe("seek:7.04");

    /** the same for a replay from the end */
    const replay = (theirs: boolean, mine: boolean) => {
      const r = pausedRoom(V2);
      const end = () => (r.player.t = 599.8);
      if (mine) {
        end();
        r.engine.applyRemote(r.remote({ pos: 0, playing: true }));
        starts(r, 1200);
        r.run(3000);
        r.engine.applyRemote(r.remote({ pos: 599.8, playing: false }));
        r.run(1500);
        r.player.log.length = 0;
      }
      expect(v2of(r).samples.resumeSeek).toBe(mine ? 1 : 0);
      end();
      r.engine.applyRemote(r.remote({ pos: 0, playing: true, at: r.clock.wall + 900 - 40, start: note({ kind: "resumeSeek", lead: 900, learned: theirs }) }));
      return r.player.log[0];
    };
    expect([replay(true, true), replay(true, false), replay(false, true), replay(false, false)]).toEqual([
      "seek:0.34",
      "seek:0.04",
      "seek:0.04",
      "seek:0.04",
    ]);

    // a start both just make (no seek): never its own latency, however well known
    const r = pausedRoom(V2);
    learnsAfterSeek(r, 1500);
    r.engine.applyRemote(r.remote({ pos: 60, playing: false }));
    r.pass(100);
    r.player.log.length = 0;
    r.engine.applyRemote(r.remote({ pos: 60, playing: true, at: r.clock.wall + 860, start: note({ kind: "afterSeek", lead: 900, learned: true }) }));
    expect(r.player.log).toEqual(["play"]);
  });

  it("once the sender plays, a phone that joins late is aimed with what it has learned itself, else with the sender's own time", () => {
    // the play itself never came (or the page was reloaded): the second message, 1.5 s after the room's start
    const joins = (n: Partial<StartNote>, st: number, cold?: number) => {
      const r = pausedRoom(V2);
      if (cold !== undefined) {
        r.player.st = PS.CUED;
        r.engine.applyRemote(r.remote({ pos: 7, playing: true }));
        starts(r, cold);
        r.run(3000);
        r.engine.applyRemote(r.remote({ pos: 7, playing: false }));
        r.run(1500);
        r.player.log.length = 0;
      }
      r.player.st = st;
      const play = r.remote({ pos: 7, playing: true, at: r.clock.wall - 1500, start: note(n) });
      r.engine.applyRemote(measured(play, 500));
      return [r.player.log, v2of(r).last!.lead];
    };
    // the room is at 8 s by the sender's real start; a new page has only that phone's cold start to go by
    expect(joins({ kind: "cold", lead: 1300, learned: true }, PS.CUED)).toEqual([["seek:9.30", "play"], 1.3]);
    expect(joins({ kind: "resumeSeek", lead: 1300, learned: true }, PS.PAUSED)).toEqual([["seek:9.30", "play"], 1.3]);
    // one of its own is worth more, even if the sender never measured its own
    for (const learned of [true, false])
      expect(joins({ kind: "cold", lead: 1300, learned }, PS.CUED, 1700)).toEqual([["seek:9.70", "play"], 1.7]);
    // that the sender had just seeked says nothing about this start
    expect(joins({ kind: "afterSeek", lead: 1300, learned: true }, PS.PAUSED)).toEqual([["seek:8.75", "play"], 0.75]);

    // paused where the room will be 250 ms on, which is what a resume takes here: it is just started, however slow the
    // sender's was; a page that has not made one yet goes by the sender's
    const near = (own: boolean) => {
      const r = own ? follows().r : pausedRoom(V2);
      r.engine.applyRemote(r.remote({ pos: 7, playing: false }));
      r.player.st = PS.PAUSED;
      r.run(1500);
      r.player.log.length = 0;
      r.player.t = 8.25;
      r.engine.applyRemote(measured(r.remote({ pos: 7, playing: true, at: r.clock.wall - 1500, start: note({ lead: 900, learned: true }) }), 500));
      return [r.player.log, v2of(r).last!.kind];
    };
    expect(near(true)).toEqual([["play"], "resume"]);
    expect(near(false)).toEqual([["seek:8.75", "play"], "resumeSeek"]);
  });

  it("a play on YouTube's controls there: this phone's own learning decides here", () => {
    const r = pausedRoom(V2);
    learnsAfterSeek(r, 900);
    r.engine.applyRemote(r.remote({ pos: 60, playing: false }));
    r.pass(100);
    r.player.log.length = 0;
    r.engine.applyRemote(r.remote({ pos: 60, playing: true, at: r.clock.wall - 40, start: note({ kind: null, lead: 0 }) }));
    expect(r.player.log).toEqual(["seek:60.79", "play"]);
    expect(v2of(r).starts.at(-1)).toMatchObject({ kind: "resumeSeek", sender: { kind: null, lead: 0 } });
  });

  it("our real start is measured once the player plays steadily, and told once: the same play again, nothing saved", () => {
    const r = pausedRoom(V2);
    const t0 = r.clock.wall;
    r.engine.play();
    const play = { ...r.published[0] };
    starts(r, 880); // planned: 250 ms
    r.run(250); // t0 + 1130: our own commands still settle
    expect(r.announced).toEqual([]);
    expect(r.engine.shared!.start).toEqual({ ver: 4, kind: "resume", lead: 250, learned: false });
    r.run(250);
    const told = { ...play, start: { ver: 4, kind: "resume", lead: 250, learned: false, began: t0 + 880 } };
    expect(r.announced).toEqual([told]);
    expect(r.engine.debugInfo().lastDrift).toBeCloseTo(-0.63, 6); // the same tick goes on to the drift correction
    r.run(5000);
    // once; what was published, and so saved, stays the plan, and the states keep their order (`at`)
    expect(r.announced).toEqual([told]);
    expect(r.published).toEqual([play]);
    expect(r.engine.shared).toEqual(told);
    // nobody has said that it goes by it: this phone stays on the plan, 630 ms behind it, as before R5
    expect(r.engine.debugInfo()).toMatchObject({ lastDrift: expect.closeTo(-0.63, 6), corrections: 0 });
    expect(r.player.log).toEqual(["play"]);
    expect(v2of(r)).toMatchObject({ aligns: 0 });
    expect(v2of(r).starts.at(-1)).toMatchObject({ by: "own", sender: null, late: 630, off: null, aligned: null, agreed: false });
  });

  it("the sender goes by its measured start once the other phone says that it does; no other copy of the play changes anything", () => {
    /** our play, `late` ms late; what comes back 100 ms after we told it; then the player stalls for `stall` s */
    const answered = (late: number, back: (told: PlaybackState) => PlaybackState | null, stall = 0, source: "broadcast" | "db" = "broadcast") => {
      const r = pausedRoom(V2);
      r.engine.play();
      starts(r, 250 + late);
      r.run(1500);
      const told = r.announced[0];
      const x = back(told);
      r.pass(100);
      if (x) expect(r.engine.applyRemote(structuredClone(x), source)).toBe(false);
      r.player.t -= stall;
      r.run(1000);
      const i = r.engine.debugInfo();
      return { drift: Math.round(i.lastDrift! * 1000), corrections: i.corrections, agreed: v2of(r).starts.at(-1)!.agreed, sent: r.announced.length, r, told };
    };
    // the other phone goes by our measured start, so do we; `at`, which orders the states, stays
    const both = answered(630, heard);
    expect(both).toMatchObject({ drift: 0, corrections: 0, agreed: true, sent: 1 });
    expect(both.r.engine.shared).toEqual(both.told);
    expect(both.r.player.log).toEqual(["play"]);
    // nothing came back (the message was lost, or another version there): the plan
    const plan = { drift: -630, agreed: false, sent: 1 };
    expect(answered(630, () => null)).toMatchObject(plan);
    // the measured play as we sent it: a phone in the default mode or of another version holds it and stays on `at`
    expect(answered(630, (told) => told)).toMatchObject(plan);
    expect(answered(630, (told) => ({ ...told, start: { ...told.start!, heard: 1 as unknown as boolean } }))).toMatchObject(plan);
    // the database's copy, or a copy with another start, says nothing about the other phone
    expect(answered(630, heard, 0, "db")).toMatchObject(plan);
    expect(answered(630, (told) => heard({ ...told, start: { ...told.start!, began: told.start!.began! + 7 } }))).toMatchObject(plan);
    expect(answered(630, (told) => heard({ ...told, start: { ...told.start!, ver: 2 } }))).toMatchObject(plan);
    // so the drift correction holds this player where the other phone is: 0.9 s late, then 0.2 s more
    expect(answered(900, () => null, 0.2)).toMatchObject({ corrections: 1 }); // 1.1 s behind the plan, as today
    expect(answered(900, heard, 0.2)).toMatchObject({ drift: -200, corrections: 0 }); // 0.2 s behind the common start
    // and only for this play: the next one is on its plan until it is measured and sent back
    both.r.engine.pause();
    both.r.run(1500);
    both.r.engine.play();
    starts(both.r, 880 + 630); // 880 ms: what this phone learned from the first one
    both.r.run(2000);
    expect(both.r.engine.debugInfo().lastDrift).toBeCloseTo(-0.63, 6);
    expect(v2of(both.r).starts.at(-1)!.agreed).toBe(false);
  });

  it("a copy of the play without the measured start: that phone never got it, so it is sent again, by whoever has it", () => {
    // the sender's: the other phone (or an old one, or its own first message coming back) sends the plan only
    const own = pausedRoom(V2);
    own.engine.play();
    const play = own.published[0];
    starts(own, 880);
    own.engine.applyRemote(structuredClone(play)); // nothing measured yet: nothing to send
    expect(own.announced).toEqual([]);
    own.run(1500);
    const told = own.announced[0];
    own.engine.applyRemote(structuredClone(play));
    expect(own.announced).toEqual([told, told]);
    own.engine.applyRemote({ ...play, start: undefined }); // a version that drops the note
    expect(own.announced).toEqual([told, told, told]);
    own.engine.applyRemote({ ...play, by: "", device: "", start: undefined }, "db"); // the row never has it
    own.engine.applyRemote(structuredClone(told)); // that phone has it: it stops here
    own.engine.applyRemote(heard(told));
    expect(own.announced).toHaveLength(3);

    // the receiver's: the sender itself lost it (its page was reloaded and it holds the row)
    const { r, play: theirs } = follows();
    r.engine.applyRemote(measured(theirs, 200));
    const back = heard(measured(theirs, 200));
    expect(r.announced).toEqual([back]);
    r.engine.applyRemote(structuredClone(theirs));
    expect(r.announced).toEqual([back, back]);
    // the sender has it, but not the word that this phone goes by it (that message was lost)
    r.engine.applyRemote(measured(theirs, 200));
    expect(r.announced).toEqual([back, back, back]);
    r.engine.applyRemote(structuredClone(back)); // said already, by whoever: it stops here
    r.engine.applyRemote({ ...measured(theirs, 200), by: "", device: "", start: undefined }, "db");
    expect(r.announced).toHaveLength(3);
    expect(r.published).toEqual([]);
    // over: a play that is not the room's state any more is not sent
    r.engine.applyRemote(r.remote({ pos: 9, playing: false }));
    r.engine.applyRemote(structuredClone(theirs));
    r.engine.applyRemote(measured(theirs, 200));
    expect(r.announced).toHaveLength(3);
  });

  it("two phones never keep a message going, whatever either holds and whatever copy comes, a broken one too", () => {
    const play = { ...rig().remote({ pos: 7, playing: true, at: NOW + 200 }), eventId: "b-1", start: note() };
    const with630 = measured(play, 630);
    const states: (PlaybackState | null)[] = [
      null,
      play,
      with630,
      heard(with630),
      measured(play, 500),
      { ...play, start: undefined },
      { ...with630, start: { ...with630.start!, ver: 5 } }, // another revision's
      { ...with630, at: play.at - 1500 }, // that phone holds another time for it, so the start is too far off there
      { ...with630, playing: false },
    ];
    for (const [i, held] of states.entries())
      for (const [j, other] of states.entries())
        for (const [k, first] of states.entries()) {
          if (!first) continue;
          // a: the phone whose play it is; b: the other one
          const a = pausedRoom({ ...V2, device: "dev-b" });
          const b = pausedRoom(V2);
          for (const [p, s] of [
            [a, held],
            [b, other],
          ] as const)
            if (s) p.engine.applyRemote(structuredClone(s), "peer");
          a.announced.length = b.announced.length = 0;
          let turn = [a, b];
          let msg: PlaybackState | undefined = first;
          let hops = 0;
          while (msg && hops < 20) {
            hops++;
            const to = turn[1];
            const n = to.announced.length;
            to.engine.applyRemote(structuredClone(msg));
            msg = to.announced[n];
            turn = [turn[1], turn[0]];
          }
          expect(hops, `${i} ${j} ${k}`).toBeLessThanOrEqual(3);
        }

    // the same for the phone that pressed Play itself, whichever of its two messages came through, or an old copy of its play
    for (const [j, held] of [null, "play", "told", "back"].entries())
      for (const [k, first] of ["play", "told", "back"].entries()) {
        const a = pausedRoom(V2);
        a.engine.play();
        starts(a, 880);
        a.run(1500);
        const told = a.announced[0];
        const message = (x: string) => structuredClone(x === "play" ? a.published[0] : x === "told" ? told : heard(told));
        const b = pausedRoom({ ...V2, device: "dev-b" });
        if (held) b.engine.applyRemote(message(held), "peer");
        a.announced.length = b.announced.length = 0;
        // that copy reaches the other phone or, sent back by it, this one
        for (const start of [
          [a, b],
          [b, a],
        ]) {
          let turn = start;
          let msg: PlaybackState | undefined = message(first);
          let hops = 0;
          while (msg && hops < 20) {
            hops++;
            const to = turn[1];
            const n = to.announced.length;
            to.engine.applyRemote(structuredClone(msg));
            msg = to.announced[n];
            turn = [turn[1], turn[0]];
          }
          expect(hops, `own ${j} ${k}`).toBeLessThanOrEqual(3);
        }
        // whatever was lost on the way, a hello from either side settles it
        b.engine.applyRemote(structuredClone(a.engine.shared!));
        a.engine.applyRemote(structuredClone(b.announced.at(-1) ?? b.engine.shared!));
        expect(v2of(a).starts.at(-1)!.agreed, `own ${j} ${k}`).toBe(true);
        expect(b.engine.shared!.start!.began).toBe(told.start!.began);
      }
  });

  it("the other phone's word may come late: a player that was put on the plan meanwhile is compared with the common start, once", () => {
    /** our play, 630 ms late, told; `meanwhile`; then the other phone says that it goes by that start. Off by (ms) before and after, moved */
    const late = (meanwhile: (r: Rig, page: { hidden: boolean }) => void) => {
      const page = { hidden: false };
      const r = pausedRoom({ ...V2, hidden: () => page.hidden });
      r.engine.play();
      starts(r, 880);
      r.run(1500);
      meanwhile(r, page);
      r.run(3000);
      const off = () => Math.round(r.engine.debugInfo().lastDrift! * 1000) + 0;
      const before = [off(), v2of(r).aligns];
      r.engine.applyRemote(heard(r.announced[0]));
      r.run(3000);
      const after = [off(), v2of(r).aligns];
      // from then on it is the 1 s drift rule again, whatever comes once more
      r.player.t -= 0.5;
      r.engine.applyRemote(heard(r.announced[0]));
      r.run(3000);
      expect([off(), v2of(r).aligns]).toEqual([after[0] - 500, after[1]]);
      expect(r.published).toHaveLength(1);
      return { before, after, starts: v2of(r).starts };
    };
    // it played on: 630 ms behind the plan, exactly where the common start is
    const quiet = late(() => undefined);
    expect(quiet).toMatchObject({ before: [-630, 0], after: [0, 0], starts: [{ late: 630, off: expect.closeTo(0, 6), aligned: false, agreed: true }] });
    // a stall of 0.45 s: 1.08 s behind the plan, so the drift correction put it there (250 ms ahead: this fake's seek
    // takes no time). 880 ms ahead of the common start: one seek (given 300 ms)
    expect(
      late((r) => {
        r.player.t -= 0.45;
      }),
    ).toMatchObject({ before: [250, 0], after: [300, 1], starts: [{ late: 630, off: expect.closeTo(0.88, 6), aligned: true, agreed: true }] });
    // the page was away and the player played on: the return puts it on the plan
    expect(
      late((r, page) => {
        page.hidden = true;
        r.engine.onHidden();
        r.pass(5000);
        page.hidden = false;
        r.engine.resync();
      }),
    ).toMatchObject({ before: [250, 0], after: [300, 1], starts: [{ agreed: true }] });
    // or the phone had paused it: started again on the plan, in a record of its own
    expect(
      late((r, page) => {
        page.hidden = true;
        r.engine.onHidden();
        r.player.st = PS.PAUSED;
        r.pass(5000);
        page.hidden = false;
        r.engine.resync();
        starts(r, 750);
      }),
    ).toMatchObject({
      before: [0, 0],
      after: [300, 1],
      starts: [
        { by: "own", late: 630, off: null, aligned: null, agreed: true },
        { by: "remote", late: 630, off: expect.closeTo(0.63, 6), aligned: true, agreed: null },
      ],
    });
  });

  it("agreed once, our play stays on the common start: after a return, on a new player, when the page only asks again", () => {
    /** our play, 630 ms late and agreed; `again` at the same moment each time; then where the player is sent, and 3 s later how far off it is (ms) */
    const after = (again: (r: Rig, page: { hidden: boolean }) => P | void, ms: number) => {
      const page = { hidden: false };
      const r = pausedRoom({ ...V2, hidden: () => page.hidden });
      r.engine.play();
      const { at } = r.published[0];
      starts(r, 880);
      r.run(1500);
      r.engine.applyRemote(heard(r.announced[0]));
      r.run(1000);
      const p = again(r, page) ?? r.player;
      const now = r.clock.wall;
      const [sent] = p.log.filter((x) => x.startsWith("seek:")).slice(-1);
      // where the room is by the plan at that moment; the common start is 0.63 s behind that
      const planned = 7 + (now - at) / 1000;
      if (p === r.player) starts(r, ms);
      r.run(3000);
      return { sent: sent ? Math.round((Number(sent.slice(5)) - planned) * 100) / 100 + 0 : null, off: Math.round(r.engine.debugInfo().lastDrift! * 1000) + 0, r };
    };
    const paused = (r: Rig, page: { hidden: boolean }) => {
      page.hidden = true;
      r.engine.onHidden();
      r.player.st = PS.PAUSED;
      r.pass(10_000);
      page.hidden = false;
      r.player.log.length = 0;
    };
    // the page comes back and asks: sent ahead by a start with a seek (750 ms), on the common start
    const back = after((r, page) => {
      paused(r, page);
      r.engine.resync();
    }, 750);
    expect(back).toMatchObject({ sent: 0.12, off: 0 });
    // or a tick is first
    expect(
      after((r, page) => {
        paused(r, page);
        r.engine.tick();
      }, 200),
    ).toMatchObject({ sent: -0.63, off: -200 });
    // the player was built anew
    const fresh = after((r) => {
      r.engine.detach();
      const p = new P();
      p.id = VID;
      p.st = PS.PAUSED;
      p.t = 7;
      r.engine.attach(p);
      return p;
    }, 0);
    expect(fresh.sent).toBe(0.12);
    // the page only asks again: the player is right where it is
    const asked = after((r) => {
      r.player.log.length = 0;
      r.engine.resync();
    }, 0);
    expect(asked).toMatchObject({ sent: null, off: 0 });
    expect(asked.r.player.log).toEqual([]);
    // the other phone's word comes while our page is away: after the return the player is right where it is, too
    const page = { hidden: false };
    const left = pausedRoom({ ...V2, hidden: () => page.hidden });
    left.engine.play();
    starts(left, 880);
    left.run(1500);
    left.player.log.length = 0;
    page.hidden = true;
    left.engine.onHidden();
    left.engine.applyRemote(heard(left.announced[0]));
    left.pass(1000);
    page.hidden = false;
    left.engine.resync();
    left.run(3000);
    expect(left.player.log).toEqual([]);
    expect(left.engine.debugInfo().lastDrift).toBeCloseTo(0, 6);
    expect(v2of(left).starts).toMatchObject([{ agreed: true }]);
  });

  it("our play is measured whatever started the player: a second try, the user's tap; and told with a play on YouTube's controls too", () => {
    // playVideo went unheard: the tick tries again
    const again = pausedRoom(V2, new SlowP());
    again.engine.play();
    again.run(1500);
    expect(again.player.log).toEqual(["play", expect.stringMatching(/^seek:/), "play"]);
    again.player.loaded();
    starts(again, 400);
    again.run(3000);
    expect(again.announced).toHaveLength(1);
    expect(v2of(again).starts).toMatchObject([{ by: "own", end: "retry", ms: null, late: expect.any(Number), agreed: false }]);
    const { began } = again.announced[0].start!;
    expect(again.player.t).toBeCloseTo(7 + (again.clock.wall - began!) / 1000, 6); // where its video really is

    // a play on YouTube's controls whose video stalls for 0.6 s at once: the others go by where it is, and so does it
    const tube = pausedRoom(V2);
    tube.player.st = PS.BUFFERING;
    tube.engine.onPlayerState(PS.BUFFERING);
    tube.pass(300);
    tube.player.st = PS.PLAYING;
    tube.engine.onPlayerState(PS.PLAYING);
    expect(tube.published).toHaveLength(1);
    tube.pass(600);
    tube.player.t -= 0.6;
    tube.run(1500);
    expect(tube.announced).toHaveLength(1);
    expect(tube.announced[0].start).toEqual({ ver: 4, kind: null, lead: 0, learned: false, began: expect.closeTo(tube.published[0].at + 600, 3) });
    expect(tube.engine.debugInfo().lastDrift).toBeCloseTo(-0.6, 6); // the plan, until it is heard
    tube.engine.applyRemote(heard(tube.announced[0]));
    tube.run(1000);
    expect(tube.engine.debugInfo().lastDrift).toBeCloseTo(0, 6);
    expect(v2of(tube)).toMatchObject({ aligns: 0, starts: [] }); // no start of this app: no record
  });

  it("the measured start counts whenever it comes: while this phone waits for the user's tap, and while its page is away", () => {
    // autoplay is blocked: the banner is up when the sender's start is told; the user taps, and the video starts 700 ms later
    const tap = pausedRoom(V2, new SlowP());
    const play = tap.remote({ pos: 7, playing: true, at: tap.clock.wall + 210, start: note() });
    tap.engine.applyRemote(play);
    tap.run(6000);
    expect(tap.engine.snapshot().needsTap).toBe(true);
    tap.engine.applyRemote(measured(play, 630));
    expect(tap.announced).toEqual([heard(measured(play, 630))]);
    tap.run(2000);
    tap.player.log.length = 0;
    tap.engine.unlock();
    const real = 7 + (tap.clock.wall - play.at - 630) / 1000;
    expect(tap.player.log).toEqual([`seek:${real.toFixed(2)}`, "play"]); // to the common start, not the plan
    tap.player.loaded();
    starts(tap, 400);
    expect(tap.engine.snapshot().needsTap).toBe(false);
    tap.run(3000);
    // 400 ms behind it: compared like any other start, once
    expect(v2of(tap).aligns).toBe(1);
    expect(tap.engine.debugInfo().lastDrift).toBeCloseTo(0.3, 6);

    // the page is in the background
    const page = { hidden: false };
    const away = pausedRoom({ ...V2, hidden: () => page.hidden });
    const other = away.remote({ pos: 7, playing: true, at: away.clock.wall + 210, start: note() });
    away.engine.applyRemote(other);
    starts(away, 250);
    page.hidden = true;
    away.engine.onHidden();
    away.pass(1000);
    away.engine.applyRemote(measured(other, 630));
    expect(away.announced).toEqual([heard(measured(other, 630))]);
    page.hidden = false;
    away.engine.resync();
    away.run(3000);
    expect(away.engine.debugInfo().lastDrift).toBeCloseTo(0.25, 6); // resync() puts a player 0.59 s off there itself
    expect(away.engine.debugInfo().room!).toBeCloseTo(7 + (away.clock.wall - other.at - 630) / 1000, 6);
  });

  it("a page that was hidden before the measurement tells nothing after the return: that start is another one", () => {
    /** our play; the page goes to the background 0.6 s later, for 60 s; `back`: what brings the player back */
    const away = (back: (r: Rig) => void) => {
      const page = { hidden: false };
      const r = pausedRoom({ ...V2, hidden: () => page.hidden });
      r.engine.play();
      starts(r, 250);
      r.run(500);
      page.hidden = true;
      r.engine.onHidden();
      r.player.st = PS.PAUSED; // iOS pauses it
      r.engine.onPlayerState(PS.PAUSED);
      r.run(60_000);
      page.hidden = false;
      r.player.log.length = 0;
      back(r);
      expect(r.player.log.filter((x) => x === "play")).toHaveLength(1);
      starts(r, 900);
      r.run(5000);
      return r;
    };
    // the page asks the database first, or a tick is quicker and starts the player itself (no record of its own)
    for (const back of [(r: Rig) => r.engine.resync(), (r: Rig) => r.run(250)]) {
      const r = away(back);
      expect(r.announced).toEqual([]);
      expect(r.engine.shared!.start!.began).toBeUndefined();
      expect(r.published).toHaveLength(1);
      expect(r.player.st).toBe(PS.PLAYING);
    }
    // measured before it went away: the start is known, and the return is compared with it
    const known = pausedRoom(V2);
    known.engine.play();
    starts(known, 250);
    known.run(1500);
    known.engine.onHidden();
    known.engine.resync();
    known.run(3000);
    expect(known.announced).toHaveLength(1);
    expect(v2of(known).aligns).toBe(0);
  });

  it("our own play started here once more goes by what this phone knows now, not by what it told the other one", () => {
    const r = pausedRoom(V2);
    r.player.st = PS.CUED;
    r.engine.play();
    starts(r, 1300);
    r.run(3000);
    r.engine.pause();
    r.run(1500);
    // the next cold play tells the other phone 1300 ms
    r.player.st = PS.CUED;
    r.engine.play();
    expect(r.published.at(-1)!.start).toEqual(note({ kind: "cold", lead: 1300, learned: true }));
    // 500 ms later the player stands paused where it was to start, and the page comes back
    r.player.st = PS.BUFFERING;
    r.pass(500);
    r.player.st = PS.PAUSED;
    r.player.log.length = 0;
    r.engine.resync();
    // a resume takes 250 ms here, so it is in time; with the 1300 ms it told it would be sent 0.5 s ahead
    expect(r.player.log).toEqual(["play"]);
    expect(v2of(r).starts.at(-1)).toMatchObject({ kind: "resume", lead: 0.25, sender: null });
  });

  it("a reloaded page takes its own play from the other phone, before or after the database; the default mode still drops it", () => {
    const reloaded = (extra: Partial<EngineOptions>, play: PlaybackState) => {
      const r = rig(extra); // the same tab: the same device id, "dev-a"
      r.player.id = VID;
      r.player.st = PS.PAUSED;
      r.player.t = 7;
      return { r, took: r.engine.applyRemote(structuredClone(play)) };
    };
    const play: PlaybackState = { videoId: VID, playing: true, pos: 7, at: NOW - 3000, eventId: "a-old", by: "yigit", device: "dev-a", start: { ...note(), began: NOW - 2400 } };
    const { r, took } = reloaded(V2, play);
    expect(took).toBe(true);
    // held as nobody's, like the row: it is compared with the measured start, and measured by no one again
    const held = heard({ ...play, device: "" });
    expect(r.engine.shared).toEqual(held);
    expect(r.player.log).toEqual(["seek:10.15", "play"]); // 2.4 s in, 750 ms for its own seek
    starts(r, 750);
    r.engine.applyRemote({ ...play, by: "", device: "", start: undefined }, "db"); // the row comes second: known
    r.run(3000);
    expect(v2of(r).starts.at(-1)).toMatchObject({ late: 600, off: expect.closeTo(0, 6), aligned: false, agreed: null });
    expect(r.published).toEqual([]);
    expect(r.announced).toEqual([held]); // it goes by that start
    // it is still in charge of the room
    r.engine.pause();
    expect(r.published).toHaveLength(1);
    expect(r.published[0]).toMatchObject({ playing: false, device: "dev-a" });
    // the other phone gets that copy back, "goes by it" and all: this is no play of its own, so it has nothing to agree to
    const { r: other, play: theirs } = follows();
    other.engine.applyRemote(measured(theirs, 0));
    other.run(1000);
    const [record] = v2of(other).starts;
    expect(record).toMatchObject({ by: "remote", late: 0, agreed: null });
    other.engine.applyRemote({ ...heard(measured(theirs, 0)), device: "" });
    expect(v2of(other).starts).toEqual([record]);
    expect(other.announced).toHaveLength(1); // its own answer of before

    const plain = reloaded({}, play);
    expect(plain.took).toBe(false);
    expect(plain.r.engine.shared).toBeNull();
    expect(plain.r.player.log).toEqual([]);
    // the row comes late there: refused, because the id is known (as before R5)
    expect(plain.r.engine.applyRemote({ ...play, by: "", device: "" }, "db")).toBe(false);
  });

  it("a time that did not move with the clock is not measured: the next steady tick is", () => {
    /** when it was measured, and what: the player stands still for `hold` s of the last interval before that */
    const stalled = (hold: number) => {
      const r = pausedRoom(V2);
      const t0 = r.clock.wall;
      r.engine.play();
      starts(r, 250);
      r.run(750);
      r.player.t -= hold;
      const seen: [number, number][] = [];
      for (let i = 0; i < 4 && !seen.length; i++) {
        r.run(250);
        if (r.announced.length) seen.push([r.clock.wall - t0, Math.round(r.announced[0].start!.began! - t0)]);
      }
      return seen[0];
    };
    expect(stalled(0)).toEqual([1250, 250]);
    expect(stalled(0.09)).toEqual([1250, 340]);
    expect(stalled(0.11)).toEqual([1500, 360]); // that tick is skipped, the next one is steady
    expect(stalled(-0.11)).toEqual([1500, 140]);
  });

  it("a start further off than the drift limit is corrected first, then told; none is told at the video's end", () => {
    const r = pausedRoom(V2);
    r.engine.play();
    const play = { ...r.published[0] };
    starts(r, 1600); // 1350 ms behind the plan: past the 1 s limit
    r.run(500);
    expect(r.announced).toEqual([]);
    expect(r.engine.debugInfo().corrections).toBe(1); // two strikes, as before
    r.run(3000);
    expect(r.announced).toEqual([{ ...play, start: { ...play.start!, began: expect.closeTo(play.at - 250, 0) } }]);
    expect(r.engine.debugInfo().corrections).toBe(1);

    // the other way round: it expected 1.7 s, as after its last seek, and took 250 ms
    const early = pausedRoom(V2);
    learnsAfterSeek(early, 1700);
    const { corrections } = early.engine.debugInfo();
    early.engine.seekTo(40);
    early.pass(100);
    early.engine.play();
    const soon = { ...early.published.at(-1)! };
    expect(soon.start).toMatchObject({ kind: "afterSeek", lead: 1700 });
    starts(early, 250);
    early.run(5000);
    expect(early.engine.debugInfo().corrections).toBe(corrections + 1);
    expect(early.announced).toEqual([{ ...soon, start: { ...soon.start!, began: expect.closeTo(soon.at - 250, 0) } }]);

    const end = pausedRoom(V2);
    end.player.t = 598.6;
    end.engine.play();
    starts(end, 250);
    end.run(2500);
    expect(end.announced).toEqual([]);
  });

  it("the receiver compares its start with the sender's real one once: more than 300 ms apart it moves, once", () => {
    // the sender started 630 ms late; this phone was on plan (40 ms behind it): 590 ms ahead of the sender
    const { r, play } = follows();
    const t = r.player.t;
    expect(r.engine.applyRemote(measured(play, 630))).toBe(false); // not a new state
    r.run(250);
    expect(r.player.log).toEqual(["play", `seek:${(t + 0.25 - 0.59 + 0.3).toFixed(2)}`]); // the sender's place, ahead by the time such a seek takes
    expect(v2of(r).aligns).toBe(1);
    expect(v2of(r).starts.at(-1)).toMatchObject({
      by: "remote",
      sender: { kind: "resume", lead: 250, learned: false },
      late: 630,
      off: expect.closeTo(0.59, 6),
      aligned: true,
      agreed: null,
    });
    r.run(5000);
    r.engine.applyRemote(measured(play, 630)); // it came twice: the sender has not heard that this phone goes by it
    expect(v2of(r).starts.at(-1)!.agreed).toBeNull(); // only the phone whose play it is waits for an answer
    r.engine.applyRemote(measured(play, -300)); // and once more, different
    r.run(5000);
    expect(r.player.log).toHaveLength(2);
    expect(v2of(r).aligns).toBe(1);
    expect(r.engine.shared!.start!.began).toBe(play.at + 630);
    expect(r.engine.shared!.at).toBe(play.at);
    expect(r.engine.debugInfo().corrections).toBe(0); // the drift correction had nothing to do
    expect(r.published).toEqual([]);
    const back = heard(measured(play, 630)); // "I go by it too", each time it is asked, and always by the first one
    expect(r.announced).toEqual([back, back, back]);
  });

  it("how long the alignment's seek stops this player is learned from where it is afterwards, not from when YouTube says PLAYING", () => {
    /**
     * the other phone's play, measured 630 ms late: this one is moved. Its player stands still for
     * `stop` ms and says PLAYING after `said` ms. The next alignment's aim (ms), and how far off this one ended
     */
    const moved = (r: Rig, stop: number, said: number, during: (r: Rig) => void = () => undefined) => {
      const play = r.remote({ pos: r.player.t, playing: true, at: r.clock.wall + 210, start: note() });
      r.engine.applyRemote(play);
      starts(r, 250);
      r.run(1500);
      const n = v2of(r).aligns;
      r.engine.applyRemote(measured(play, 630));
      r.run(250);
      expect(v2of(r).aligns).toBe(n + 1);
      const to = r.player.t;
      if (said > 0) {
        r.player.st = PS.BUFFERING;
        r.engine.onPlayerState(PS.BUFFERING);
        during(r);
        r.pass(said);
        r.player.t = to + Math.max(0, said - stop) / 1000;
        if (r.player.st === PS.BUFFERING) r.player.st = PS.PLAYING;
        r.engine.onPlayerState(r.player.st);
      }
      r.run(2000);
      const rec = v2of(r).starts.at(-1)!;
      const [measuredStop, left] = [rec.stop, rec.left === null ? null : rec.left * 1000].map((x) => (x === null ? null : Math.round(x) + 0));
      return { aim: Math.round(v2of(r).alignLead * 1000) + 0, off: Math.round((r.player.t - r.engine.debugInfo().room!) * 1000) + 0, stop: measuredStop, left };
    };
    const again = (r: Rig) => {
      r.engine.applyRemote(r.remote({ pos: r.player.t, playing: false }));
      r.run(1500);
      return r;
    };
    // before the first one: 300 ms, as much as the start threshold
    const r = pausedRoom(V2);
    expect(v2of(r).alignLead).toBe(0.3);
    // it stopped for 200 ms: 100 ms less than expected, so it ends 100 ms ahead, and the next one is aimed with 200
    expect(moved(r, 200, 200)).toEqual({ aim: 200, off: 100, stop: 200, left: 100 });
    expect(moved(again(r), 200, 200)).toEqual({ aim: 200, off: 0, stop: 200, left: 0 });
    // PLAYING said 200 ms after the video moved again: the same
    expect(moved(pausedRoom(V2), 200, 400)).toEqual({ aim: 200, off: 100, stop: 200, left: 100 });
    // so the first one ends within the threshold, from a position that is loaded already (no stop at all, no
    // BUFFERING) to a stop of 0.6 s
    const quick = pausedRoom(V2);
    expect(moved(quick, 0, 0)).toEqual({ aim: 0, off: 300, stop: 0, left: 300 });
    expect(moved(again(quick), 0, 0)).toEqual({ aim: 0, off: 0, stop: 0, left: 0 });
    expect(moved(pausedRoom(V2), 600, 600)).toEqual({ aim: 600, off: -300, stop: 600, left: -300 });
    // the median of the newest five
    for (const ms of [500, 100, 700]) moved(again(r), ms, ms);
    expect(v2of(r).alignLead).toBeCloseTo(0.2, 9); // 200 200 500 100 700
    for (const ms of [700, 700]) moved(again(r), ms, ms);
    expect(v2of(r).alignLead).toBeCloseTo(0.7, 9); // 500 100 700 700 700
    // a load that took 3 s is an outlier: it is recorded, and teaches nothing
    expect(moved(pausedRoom(V2), 3000, 3000)).toMatchObject({ aim: 300, stop: 3000 });
    // nor does a player that is further on than the time that passed: the user moved it a little
    expect(moved(pausedRoom(V2), -700, 300)).toMatchObject({ aim: 300, stop: -700 });
    // paused, sent elsewhere or on another video before it moved again: not that seek's time
    expect(
      moved(pausedRoom(V2), 200, 200, (x) => {
        x.player.st = PS.PAUSED;
      }),
    ).toMatchObject({ aim: 300, stop: null, left: null });
    expect(moved(pausedRoom(V2), 200, 200, (x) => x.engine.seekBy(10)).aim).toBe(300);
    expect(moved(pausedRoom(V2), 200, 200, (x) => x.engine.load("abcdefghijk")).aim).toBe(300);
    // a start's own latencies are not touched by it, nor the drift correction's aim
    expect(v2of(r).samples).toEqual({ cold: 0, resume: 5, resumeSeek: 0, afterSeek: 0 });
    expect(r.engine.debugInfo().seekLead).toBe(0.25);
  });

  it("an alignment that a pause or another video cut short is not timed by the next start", () => {
    /** moved to the sender's start; 100 ms later, while that loads, `then`; how far ahead the next one aims, and what is recorded */
    const cut = (then: (r: Rig) => void) => {
      const { r, play } = follows();
      r.engine.applyRemote(measured(play, 630));
      r.run(250);
      expect(v2of(r).aligns).toBe(1);
      r.player.st = PS.BUFFERING;
      r.engine.onPlayerState(PS.BUFFERING);
      r.pass(100);
      then(r);
      r.run(3000);
      expect(r.player.st).toBe(PS.PLAYING);
      return [v2of(r).alignLead, v2of(r).starts.at(-1)!.stop];
    };
    // our own Pause, and Play 0.3 s later: 650 ms after that seek it plays
    expect(
      cut((r) => {
        r.engine.pause();
        r.engine.onPlayerState(PS.PAUSED);
        r.pass(300);
        r.engine.play();
        starts(r, 250);
      }),
    ).toEqual([0.3, null]);
    // the page rebuilds the player, and the new one stands where the room is
    expect(
      cut((r) => {
        r.engine.detach();
        r.player.st = PS.PAUSED;
        r.player.t = r.engine.debugInfo().room! + 0.25;
        r.engine.attach(r.player);
        expect(r.player.log.at(-1)).toBe("play");
        starts(r, 250);
      }),
    ).toEqual([0.3, null]);
    // the other phone's Pause, and its Play 0.3 s later
    expect(
      cut((r) => {
        const pos = r.player.t;
        r.engine.applyRemote(r.remote({ playing: false, pos, at: r.clock.wall }));
        r.player.st = PS.PAUSED;
        r.engine.onPlayerState(PS.PAUSED);
        r.pass(300);
        r.engine.applyRemote(r.remote({ playing: true, pos, at: r.clock.wall + 250, start: note() }));
        starts(r, 250);
      }),
    ).toEqual([0.3, null]);
    // the other phone goes back 1 s: the player is sent there, and that seek is another one
    expect(
      cut((r) => {
        r.engine.applyRemote(r.remote({ playing: true, pos: r.engine.debugInfo().room! - 1, at: r.clock.wall }));
        expect(r.player.log.map((x) => x.split(":")[0])).toEqual(["play", "seek", "seek"]);
        r.pass(300);
        r.player.st = PS.PLAYING;
        r.engine.onPlayerState(PS.PLAYING);
      }),
    ).toEqual([0.3, null]);
    // the user goes back 2 s on YouTube's controls: broadcast as theirs, and not that seek's time
    expect(
      cut((r) => {
        r.player.t -= 2;
        r.run(250);
        expect(r.published).toHaveLength(1);
        r.player.st = PS.PLAYING;
        r.engine.onPlayerState(PS.PLAYING);
      }),
    ).toEqual([0.3, null]);
    // the other phone plays another video by now (putting it in the room never got here)
    const other = { videoId: "abcdefghijk", playing: true };
    expect(cut((r) => void r.engine.applyRemote(r.remote({ ...other, pos: r.player.t, at: r.clock.wall + 100 })))).toEqual([0.3, null]);
  });

  it("an alignment gives its seek time: no drift strike of before counts after it, no PAUSED on the way is the user's, no start is timed over it", () => {
    // 1.06 s ahead of the plan for one tick (a strike), then the sender's real start is known: one seek, not two
    const { r, play } = follows();
    r.player.t += 1.1;
    r.run(250);
    expect(r.engine.debugInfo().lastDrift).toBeCloseTo(1.06, 6);
    r.engine.applyRemote(measured(play, 0));
    r.run(250);
    expect(v2of(r).starts.at(-1)).toMatchObject({ off: expect.closeTo(1.06, 6), aligned: true });
    expect(r.player.log).toHaveLength(2);
    // the seek loads; YouTube says PAUSED for half a second on the way
    for (const [st, ms] of [
      [PS.BUFFERING, 250],
      [PS.PAUSED, 500],
      [PS.PLAYING, 250],
    ] as const) {
      r.player.st = st;
      r.engine.onPlayerState(st);
      r.run(ms);
    }
    expect(r.published).toEqual([]);
    // the first tick that looks again, 1.25 s after the seek: more than 1 s off, and that is the first strike
    const room = () => r.engine.debugInfo().room!;
    r.player.t = room() - 1.1;
    r.run(250);
    expect(r.engine.debugInfo().lastDrift).toBeCloseTo(-1.1, 6);
    r.player.t = room();
    r.run(1000);
    expect([v2of(r).aligns, r.engine.debugInfo().corrections, r.player.log.length]).toEqual([1, 0, 2]);

    // the player moves, and YouTube has not said PLAYING yet: that start is over with the seek
    const mute = pausedRoom(V2);
    const theirs = mute.remote({ pos: 7, playing: true, at: mute.clock.wall + 210, start: note() });
    mute.engine.applyRemote(theirs);
    mute.run(1500);
    mute.engine.applyRemote(measured(theirs, 900));
    mute.run(250);
    expect(v2of(mute).starts.at(-1)).toMatchObject({ aligned: true, ms: null, end: "seek" });
    mute.engine.onPlayerState(PS.PLAYING);
    expect(v2of(mute).samples.resume).toBe(0);
  });

  it("moved back a little, then paused or stalled: Play, Pause and +10 s count from where the player stands, not from where it was sent", () => {
    /**
     * It was 0.6 s ahead; sent 0.3 s ahead of the sender it goes back 0.3 s only, and is close to its old place by the
     * next tick. `quiet`: YouTube had that place buffered, moves there at once and reports no state at all
     */
    const moved = (quiet: boolean, act: (r: Rig) => void) => {
      const { r, play } = follows();
      r.engine.applyRemote(measured(play, 640));
      r.run(250);
      expect(v2of(r).starts.at(-1)).toMatchObject({ off: expect.closeTo(0.6, 6), aligned: true });
      if (!quiet) {
        r.player.st = PS.BUFFERING;
        r.engine.onPlayerState(PS.BUFFERING);
        r.pass(400);
        r.player.st = PS.PLAYING;
        r.engine.onPlayerState(PS.PLAYING);
      }
      r.run(2000);
      act(r);
      expect(r.player.log.filter((x) => x.startsWith("seek"))).toHaveLength(1);
      return r;
    };
    for (const quiet of [false, true]) {
      // paused there, right where this player is; Play here 2.5 s and more after that seek
      const r = moved(quiet, (x) => {
        x.engine.applyRemote(x.remote({ pos: x.player.t, playing: false }));
        x.run(500);
      });
      r.engine.play();
      expect(r.published.at(-1)).toMatchObject({ playing: true, pos: r.player.t });
      // it buffers for a moment, and the user presses Pause, or +10 s
      const stall = (x: Rig) => {
        x.player.st = PS.BUFFERING;
        x.engine.onPlayerState(PS.BUFFERING);
        x.pass(300);
      };
      const paused = moved(quiet, stall);
      paused.engine.pause();
      expect(paused.published.at(-1)).toMatchObject({ playing: false, pos: paused.player.t });
      const on = moved(quiet, stall);
      const from = on.player.t;
      on.engine.seekBy(10);
      expect(on.published.at(-1)).toMatchObject({ playing: true, pos: from + 10 });
    }
  });

  it("300 ms apart is left alone, 301 ms is not, on both sides; then the 1 s drift rule holds as before", () => {
    const off = (late: number) => {
      const { r, play } = follows();
      r.engine.applyRemote(measured(play, late));
      r.run(250);
      const rec = v2of(r).starts.at(-1)!;
      return [Math.round(rec.off! * 1000), rec.aligned, r.player.log.length - 1];
    };
    expect(off(340)).toEqual([300, false, 0]);
    expect(off(341)).toEqual([301, true, 1]);
    expect(off(-260)).toEqual([-300, false, 0]);
    expect(off(-261)).toEqual([-301, true, 1]);

    // compared, 0.3 s off, left alone; 0.9 s later on it is still the drift rule's (1 s, two strikes)
    const { r, play } = follows();
    r.engine.applyRemote(measured(play, 340));
    r.run(1000);
    r.player.t += 0.6;
    r.run(2000);
    expect(r.player.log).toEqual(["play"]);
    r.player.t += 0.2; // 1.1 s ahead
    r.run(500);
    expect(r.player.log).toHaveLength(2);
    expect([v2of(r).aligns, r.engine.debugInfo().corrections]).toEqual([0, 1]);
  });

  it("the measured start waits for this phone's own: nothing is compared while it buffers or settles", () => {
    const r = pausedRoom(V2);
    const play = r.remote({ pos: 7, playing: true, at: r.clock.wall + 210, start: note() });
    r.engine.applyRemote(play);
    r.player.st = PS.BUFFERING;
    r.engine.onPlayerState(PS.BUFFERING);
    r.run(500);
    r.engine.applyRemote(measured(play, 0));
    r.run(1500); // still loading, 1.8 s behind by now
    expect([v2of(r).starts.at(-1)!.off, v2of(r).aligns]).toEqual([null, 0]);
    r.player.st = PS.PLAYING;
    r.engine.onPlayerState(PS.PLAYING);
    r.run(250); // it plays, but no two ticks have seen it move yet
    expect(v2of(r).starts.at(-1)!.off).toBeNull();
    r.run(250);
    expect(v2of(r).starts.at(-1)).toMatchObject({ late: 0, off: expect.closeTo(-1.79, 6), aligned: true });
  });

  it("the second message may come first, alone, or for a play that is over", () => {
    // it came first, or the play itself was lost: it is the play, on the measured timeline
    const r = pausedRoom(V2);
    const play = r.remote({ pos: 7, playing: true, at: r.clock.wall - 1500, start: note() });
    expect(r.engine.applyRemote(measured(play, 630))).toBe(true);
    // 870 ms into the video by the sender's real start, 750 ms for this phone's seek
    expect(r.player.log).toEqual(["seek:8.62", "play"]);
    expect(r.engine.shared).toEqual(heard(measured(play, 630)));
    // the play arriving after it changes nothing
    expect(r.engine.applyRemote(play)).toBe(false);
    expect(r.engine.shared).toEqual(heard(measured(play, 630)));

    // from a phone whose clock is 8 s ahead: the play counts from now on, and a start measured by that clock not at all
    for (const second of [false, true]) {
      const fast = pausedRoom(V2);
      const theirs = fast.remote({ pos: 7, playing: true, at: fast.clock.wall + 8000, start: note() });
      if (second) fast.engine.applyRemote(theirs);
      fast.engine.applyRemote(measured(theirs, 300));
      starts(fast, 250);
      fast.run(5000);
      expect(fast.engine.debugInfo().room).toBeCloseTo(12.25, 6);
      expect(fast.player.log).toEqual(["play"]);
    }

    // the room has moved on
    const over = follows();
    over.r.engine.applyRemote(over.r.remote({ pos: 9, playing: false }));
    const held = { ...over.r.engine.shared! };
    over.r.engine.applyRemote(measured(over.play, 630));
    expect(over.r.engine.shared).toEqual(held);
    over.r.run(3000);
    expect(v2of(over.r).aligns).toBe(0);

    // our own play is measured here only, whoever sends it back
    const own = pausedRoom(V2);
    own.engine.play();
    own.engine.applyRemote(measured(own.published[0], 500));
    own.engine.applyRemote({ ...measured(own.published[0], 500), device: "dev-b" });
    expect(own.engine.shared!.start!.began).toBeUndefined();
  });

  it("a copy from the database carries no note; the other phone's answer brings the measured start", () => {
    const r = pausedRoom(V2);
    const row = r.remote({ pos: 7, playing: true, at: r.clock.wall - 2500 });
    const play = { ...row, start: note() };
    r.engine.applyRemote({ ...row, by: "", device: "" }, "db");
    expect(v2of(r).starts.at(-1)!.sender).toBeNull();
    expect(r.player.log).toEqual(["seek:10.25", "play"]);
    starts(r, 750);
    r.engine.applyRemote(measured(play, 630));
    r.run(1500);
    expect(v2of(r).starts.at(-1)).toMatchObject({ sender: null, late: 630, off: expect.closeTo(0.63, 6), aligned: true });
    // the database rounds `at`: the largest late start the sender tells still counts here
    const rounded = pausedRoom(V2);
    const exact = rounded.remote({ pos: 7, playing: true, at: rounded.clock.wall - 1500 + 0.4, start: note() });
    rounded.engine.applyRemote({ ...exact, start: undefined, at: Math.floor(exact.at), by: "", device: "" }, "db");
    rounded.engine.applyRemote(measured(exact, 1000));
    expect(rounded.engine.shared!.start!.began).toBe(exact.at + 1000);
    // the reloaded sender itself takes it too: this copy of its play is not its own any more
    const s = pausedRoom({ ...V2, device: "dev-b" });
    const mine = s.remote({ pos: 7, playing: true, at: s.clock.wall - 2500 });
    s.engine.applyRemote({ ...mine, by: "", device: "" }, "db");
    s.engine.applyRemote(measured({ ...mine, start: note() }, 630));
    expect(s.engine.shared!.start!.began).toBe(mine.at + 630);
  });

  it("a note of another revision, or a broken one, is left out; the play itself counts as without one", () => {
    const receive = (start: unknown) => {
      const r = pausedRoom(V2);
      const play = { ...r.remote({ pos: 7, playing: true, at: r.clock.wall + 210 }), ...(start === undefined ? {} : { start }) } as PlaybackState;
      expect(r.engine.applyRemote(play)).toBe(true);
      const rec = v2of(r).starts.at(-1)!;
      return { log: r.player.log, last: v2of(r).last, sender: rec.sender, start: r.engine.shared!.start, has: "start" in r.engine.shared! };
    };
    const plain = receive(undefined);
    expect(plain).toMatchObject({ sender: null, has: false });
    const slow = { kind: "afterSeek" as const, lead: 850 };
    for (const bad of [
      { ...note(slow), ver: 3 },
      { ...note(slow), ver: 5 },
      { ...note(slow), ver: "4" },
      { kind: "afterSeek", lead: 850 },
      { ...note(slow), kind: "later" },
      { ver: 4, lead: 850 },
      { ...note(slow), lead: -1 },
      { ...note(slow), lead: 2501 },
      { ...note(slow), lead: Number.NaN },
      { ...note(slow), lead: "850" },
      { ver: 4, kind: "afterSeek" },
      null,
      7,
      "afterSeek",
      [],
    ])
      expect(receive(bad), JSON.stringify(bad)).toEqual(plain);
    expect(receive(note({ lead: 0 })).start).toEqual(note({ lead: 0 }));
    expect(receive(note({ lead: 2500 })).start).toEqual(note({ lead: 2500 }));
    // only `true` says that the sender measured it
    for (const learned of [1, "true", undefined, null]) expect(receive({ ...note(slow), learned }).start).toEqual(note(slow));
    // what the other phone goes by says nothing about this one: without a measured start there is nothing to go by
    expect(receive({ ...note(slow), heard: true }).start).toEqual(note(slow));

    // a measured start the sender would never tell: the rest of the note still counts
    const began = (x: unknown) => {
      const { r, play } = follows();
      r.engine.applyRemote({ ...play, start: { ...note(), began: x as number } });
      return r.engine.shared!.start!.began;
    };
    const { at } = follows().play;
    expect([began(at + 1000), began(at - 1000)]).toEqual([at + 1000, at - 1000]);
    for (const x of [at + 1002, at - 1002, Number.NaN, Number.POSITIVE_INFINITY, `${at}`, null]) expect(began(x)).toBeUndefined();
    // with the play itself, too
    expect(receive({ ...note(slow), began: NOW - 60_000 }).start).toEqual(note(slow));
    // a paused state has no start
    const r = pausedRoom(V2);
    r.engine.applyRemote(r.remote({ pos: 9, playing: false, start: note() }));
    expect("start" in r.engine.shared!).toBe(false);
  });

  it("the default mode takes no notice of a v2 phone's notes: the same commands and states as without them", () => {
    const script = (n?: StartNote) => {
      const r = pausedRoom();
      const s = r.remote({ pos: 7, playing: true, at: r.clock.wall + 810, ...(n ? { start: n } : {}) });
      r.engine.applyRemote(s);
      starts(r, 250);
      r.run(1500);
      if (n) r.engine.applyRemote(measured(s, 630));
      r.run(5000);
      const info = r.engine.debugInfo();
      return { log: r.player.log, published: r.published, announced: r.announced, info, t: r.player.t };
    };
    expect(script(note({ kind: "afterSeek", lead: 850 }))).toEqual(script());
    // nor of a play that comes with its measured start (this phone was away meanwhile), however late it starts here:
    // under 1 s the default mode leaves it
    const joins = (n?: StartNote) => {
      const r = pausedRoom();
      const at = r.clock.wall - 2000;
      expect(r.engine.applyRemote(r.remote({ pos: 7, playing: true, at, ...(n ? { start: { ...n, began: at + 630 } } : {}) }))).toBe(true);
      starts(r, 1100);
      r.run(5000);
      return { log: r.player.log, published: r.published, announced: r.announced, info: r.engine.debugInfo(), t: r.player.t };
    };
    expect(joins(note())).toEqual(joins());
    expect(Math.abs(joins().info.lastDrift!)).toBeGreaterThan(SYNC_V2.startThreshold);
    expect(joins().info.corrections).toBe(0);
  });

  it("a mirrored class teaches nothing by itself: this phone's own start decides what it learns", () => {
    const after = note({ kind: "afterSeek", lead: 850 });
    const start = (seek: boolean, ms: number) => {
      const r = pausedRoom(V2);
      if (seek) r.engine.applyRemote(r.remote({ pos: 40, playing: false }));
      r.pass(100);
      r.engine.applyRemote(r.remote({ pos: seek ? 40 : 7, playing: true, at: r.clock.wall + 810, start: after }));
      starts(r, ms);
      const v = v2of(r);
      return [v.starts.at(-1)!.kind, v.starts.at(-1)!.pool, v.samples, v.window.obs.length];
    };
    // nothing had moved this player: it made a plain resume, fast or slow
    expect(start(false, 280)).toEqual(["afterSeek", "resume", { cold: 0, resume: 1, resumeSeek: 0, afterSeek: 0 }, 0]);
    expect(start(false, 900)).toEqual(["afterSeek", "resume", { cold: 0, resume: 1, resumeSeek: 0, afterSeek: 0 }, 0]);
    // a seek had: by how it went
    expect(start(true, 280)).toEqual(["afterSeek", "resume", { cold: 0, resume: 1, resumeSeek: 0, afterSeek: 0 }, 1]);
    expect(start(true, 900)).toEqual(["afterSeek", "afterSeek", { cold: 0, resume: 0, resumeSeek: 0, afterSeek: 1 }, 1]);
  });

  it("a new start of the same play is planned on the measured timeline and compared again", () => {
    const { r, play } = follows();
    r.engine.applyRemote(measured(play, 630));
    r.run(2000);
    expect(v2of(r).aligns).toBe(1);
    // the page rebuilt the player: 1 s further on by the plan, 370 ms by the sender's real start
    r.engine.detach();
    const fresh = new P();
    fresh.id = VID;
    fresh.st = PS.PAUSED;
    fresh.t = 7;
    r.clock.wall = play.at + 1000;
    r.engine.attach(fresh);
    expect(fresh.log).toEqual(["seek:8.12", "play"]);
    expect(v2of(r).starts.at(-1)).toMatchObject({ sender: { kind: "resume", lead: 250 }, off: null });

    // the page came back from the background, where iOS had paused the player: 600 ms later than planned this time
    const away = () => {
      const { r, play } = follows();
      r.engine.applyRemote(measured(play, 0));
      r.run(2000);
      expect(v2of(r)).toMatchObject({ aligns: 0, starts: [{ off: expect.closeTo(-0.04, 6), aligned: false }] });
      r.engine.onHidden();
      r.player.st = PS.PAUSED;
      r.pass(5000);
      return r;
    };
    const back = away();
    back.engine.resync();
    starts(back, 1350); // given 750
    back.run(1500);
    expect(v2of(back)).toMatchObject({ aligns: 1, starts: [{ aligned: false }, { late: 0, off: expect.closeTo(-0.6, 6), aligned: true }] });

    // mostly a tick is quicker than the page, which asks the database first: it starts the player itself, just where
    // the room is then. That start has no record of its own, and the one before keeps what it says
    const tick = away();
    const [first] = v2of(tick).starts;
    tick.player.log.length = 0;
    tick.run(250);
    expect(tick.player.log).toEqual([expect.stringMatching(/^seek:/), "play"]);
    tick.player.st = PS.BUFFERING;
    tick.engine.onPlayerState(PS.BUFFERING);
    tick.pass(300);
    tick.engine.resync(); // on its way already
    expect(tick.player.log).toHaveLength(2);
    tick.pass(600);
    tick.player.st = PS.PLAYING;
    tick.engine.onPlayerState(PS.PLAYING); // 0.9 s behind: under the drift limit
    tick.run(2000);
    expect(v2of(tick)).toMatchObject({ aligns: 1, starts: [first] });
    expect(tick.player.log).toHaveLength(3);
    expect(tick.engine.debugInfo()).toMatchObject({ corrections: 0, lastDrift: expect.closeTo(0.3, 6) }); // this fake's seek takes no time

    // the same for our own play
    const page = { hidden: false };
    const own = pausedRoom({ ...V2, hidden: () => page.hidden });
    own.engine.play();
    starts(own, 250);
    own.run(1500);
    own.engine.applyRemote(heard(own.announced[0]));
    const [mine] = v2of(own).starts;
    expect(mine).toMatchObject({ by: "own", late: 0, agreed: true, off: null });
    page.hidden = true;
    own.engine.onHidden();
    own.player.st = PS.PAUSED;
    own.run(20_000);
    page.hidden = false;
    own.run(250);
    starts(own, 900);
    own.run(2000);
    expect(v2of(own)).toMatchObject({ aligns: 1, starts: [mine] });
    expect(own.announced).toHaveLength(1);

    // nobody has said that it goes by our measured start (630 ms late): the return is compared with the plan, where the
    // other phone is. If it says so later, that is about our Play, not about the start after the return
    const alone = pausedRoom(V2);
    alone.engine.play();
    starts(alone, 880);
    alone.run(1500);
    alone.engine.onHidden();
    alone.player.st = PS.PAUSED;
    alone.pass(20_000);
    alone.engine.resync();
    starts(alone, 750);
    alone.run(2000);
    expect(v2of(alone)).toMatchObject({ aligns: 0, starts: [{ agreed: false }, { by: "remote", off: expect.closeTo(0, 6), aligned: false }] });
    alone.engine.applyRemote(heard(alone.announced[0]));
    expect(v2of(alone).starts.map((x) => x.agreed)).toEqual([true, null]);
    alone.run(3000);
    expect(v2of(alone)).toMatchObject({ aligns: 1, starts: [{ off: null }, { off: expect.closeTo(0.63, 6), aligned: true }] });
  });

  it("the page starts our play once more before the player has answered: what became of the play is in the play's own record", () => {
    const r = pausedRoom(V2, new SlowP());
    r.engine.play();
    r.pass(50);
    r.engine.resync(); // the page came back just before the user pressed Play
    r.pass(10);
    starts(r, 600);
    r.run(2000);
    expect(r.player.log).toEqual(["play", "play"]);
    // planned 250 ms after Play, it began 660 ms after it
    const [own, second] = [
      { by: "own", end: "restart", ms: null, late: expect.closeTo(410, 6), off: null, agreed: false },
      { by: "remote", end: "playing", ms: 610, late: null, off: null, agreed: null },
    ];
    expect(v2of(r).starts).toMatchObject([own, second]);
    r.engine.applyRemote(heard(r.announced[0]));
    r.run(1000);
    expect(v2of(r).starts).toMatchObject([{ ...own, agreed: true }, { ...second, late: expect.closeTo(410, 6), off: expect.closeTo(0, 6), aligned: false }]);
    expect(r.announced).toHaveLength(1);
  });

  it("the reading says whether the newest record is the start this phone is in now", () => {
    const now = (r: Rig) => v2of(r).current;
    const page = { hidden: false };
    const r = pausedRoom({ ...V2, hidden: () => page.hidden });
    expect(now(r)).toBe(false);
    r.engine.play();
    expect(now(r)).toBe(true);
    starts(r, 250);
    r.run(3000);
    expect(now(r)).toBe(true);
    // the page comes back and a tick starts the player: that start has no record
    page.hidden = true;
    r.engine.onHidden();
    r.player.st = PS.PAUSED;
    r.run(5000);
    page.hidden = false;
    r.run(250);
    starts(r, 300);
    r.run(2000);
    expect([now(r), v2of(r).starts.length]).toEqual([false, 1]);
    r.engine.pause();
    r.run(1500);
    expect(now(r)).toBe(false);
    // the other phone's play has one; ours on YouTube's controls has none
    r.engine.applyRemote(r.remote({ pos: r.player.t, playing: true, at: r.clock.wall + 210, start: note() }));
    expect([now(r), v2of(r).starts.length]).toEqual([true, 2]);
    starts(r, 250);
    r.run(2000);
    r.engine.applyRemote(r.remote({ pos: r.player.t, playing: false }));
    expect(now(r)).toBe(false);
    r.run(1500);
    r.player.st = PS.PLAYING;
    r.engine.onPlayerState(PS.PLAYING);
    expect(r.engine.shared).toMatchObject({ playing: true, by: "yigit" });
    expect([now(r), v2of(r).starts.length]).toEqual([false, 2]);
  });

  it("a start under which a seek of the engine's own still loads is no plain resume: a slow one teaches the start with a seek", () => {
    const learned = (r: Rig) => [v2of(r).starts.at(-1)!.kind, v2of(r).starts.at(-1)!.seek, v2of(r).starts.at(-1)!.slow, v2of(r).starts.at(-1)!.pool];
    /** the page comes back: a tick is first (seek and play), the page's own resync 45 ms later finds the player still paused at the old time */
    const back = (ms: number) => {
      const page = { hidden: false };
      const r = pausedRoom({ ...V2, hidden: () => page.hidden }, new SlowP());
      r.engine.applyRemote(r.remote({ pos: 7, playing: true, at: r.clock.wall + 210, start: note() }));
      starts(r, 250);
      r.run(3000);
      page.hidden = true;
      r.engine.onHidden();
      r.player.st = PS.PAUSED;
      r.pass(20_000);
      page.hidden = false;
      r.player.log.length = 0;
      r.engine.tick();
      r.pass(45);
      r.engine.resync();
      expect(r.player.log).toEqual([expect.stringMatching(/^seek:/), "play", "play"]); // it stands where the tick sent it: no second seek
      r.player.loaded();
      starts(r, ms);
      return r;
    };
    const slow = back(930);
    expect(learned(slow)).toEqual(["resume", null, true, "resumeSeek"]);
    expect(v2of(slow)).toMatchObject({ samples: { resume: 1, resumeSeek: 1, afterSeek: 0 }, leads: { resume: 0.25, resumeSeek: 0.93 }, window: { obs: [] } });
    // the line is the one of R1: more than 300 ms over a resume
    expect(learned(back(551))).toEqual(["resume", null, true, "resumeSeek"]);
    expect(learned(back(550))).toEqual(["resume", null, false, "resume"]);

    // the small alignment of a pause (P5), our Play while it loads
    const p5 = pausedRoom(V2, new SlowP());
    p5.engine.applyRemote(p5.remote({ pos: 7, playing: true, at: p5.clock.wall + 210 }));
    starts(p5, 250);
    p5.run(3000);
    p5.engine.applyRemote(p5.remote({ pos: p5.player.t + 0.4, playing: false }));
    p5.pass(100);
    expect(p5.player.log.at(-1)).toMatch(/^seek:/);
    p5.engine.play();
    p5.player.loaded();
    starts(p5, 900);
    expect(learned(p5)).toEqual(["resume", null, true, "resumeSeek"]);
    // loaded already, or no such seek at all: a slow resume is a resume, as before
    const done = pausedRoom(V2);
    done.engine.play();
    starts(done, 900);
    expect(learned(done)).toEqual(["resume", null, null, "resume"]);
  });

  it("a player that comes back with another video: that load is compared as well, and no record of before is changed", () => {
    const { r, play } = follows();
    r.engine.applyRemote(measured(play, 0));
    r.run(1000);
    const [before] = v2of(r).starts;
    expect(before).toMatchObject({ off: expect.closeTo(-0.04, 6), aligned: false });
    r.engine.detach();
    r.player.id = null;
    r.player.log.length = 0;
    r.engine.attach(r.player);
    expect(r.player.log).toEqual([expect.stringMatching(/^load:.*:auto$/)]);
    starts(r, 700); // where the room was 700 ms ago
    r.run(2500);
    expect(v2of(r)).toMatchObject({ aligns: 1, starts: [before] });
  });

  it("an autoplay that needed a second try is compared too, in its own record", () => {
    const r = pausedRoom(V2);
    const play = r.remote({ pos: 7, playing: true, at: r.clock.wall + 210, start: note() });
    r.engine.applyRemote(play);
    r.player.st = PS.PAUSED; // the browser did not let it play
    r.run(1500);
    expect(r.player.log).toEqual(["play", expect.stringMatching(/^seek:/), "play"]);
    r.engine.applyRemote(measured(play, 0));
    starts(r, 700);
    r.run(2000);
    expect(v2of(r)).toMatchObject({ aligns: 1, starts: [{ end: "retry", ms: null, late: 0, off: expect.closeTo(-0.7, 6), aligned: true }] });
  });

  it("both pressed Play: the phone whose play lost is already playing, and is compared once too", () => {
    const r = pausedRoom(V2);
    r.engine.play();
    starts(r, 250);
    // the other phone's play is later: it wins, 0.4 s from where this player is (no seek at once: under 0.5 s)
    const play = r.remote({ pos: 7, playing: true, at: r.clock.wall + 100, start: note() });
    r.engine.applyRemote(play);
    r.run(1500);
    expect(r.player.log).toEqual(["play"]);
    r.engine.applyRemote(measured(play, 300));
    r.run(250);
    expect(v2of(r).aligns).toBe(1);
    expect(r.player.log).toHaveLength(2);
    // its own start was timed under its own state: that record says nothing about the other's
    expect(v2of(r).starts).toHaveLength(1);
    expect(v2of(r).starts[0]).toMatchObject({ by: "own", sender: null, off: null });

    // the same where the other play took so long to come that this phone had measured its own start by then
    const slow = pausedRoom(V2);
    slow.engine.play();
    const later = slow.remote({ pos: 7, playing: true, at: slow.clock.wall + 700, start: note() });
    starts(slow, 250);
    slow.run(2000);
    expect(slow.announced).toHaveLength(1);
    expect(slow.engine.applyRemote(later)).toBe(true);
    slow.run(1500);
    slow.engine.applyRemote(measured(later, 0));
    slow.run(250);
    expect(v2of(slow).aligns).toBe(1);
    expect(slow.player.log).toHaveLength(2);
  });

  it("a play while a paused seek still shows the old time starts where the player was sent, on both phones", () => {
    // our own: +33 s and Play at once; YouTube still shows 7 s
    const a = pausedRoom(V2, new LateP());
    a.engine.seekTo(40);
    expect(a.player.t).toBe(7);
    a.engine.play();
    expect(a.published.at(-1)).toMatchObject({ playing: true, pos: 40 });
    expect(a.player.log).toEqual(["seek:40.00", "play"]);
    starts(a, 900);
    a.run(3000);
    expect(a.published).toHaveLength(2); // and that jump is not broadcast as a scrub of the user's
    expect(a.player.t).toBeCloseTo(40 + 3, 6);

    // the other phone's seek and play, both here before the position has loaded: no needless seek
    const b = pausedRoom(V2, new LateP());
    b.engine.applyRemote(b.remote({ pos: 40, playing: false }));
    b.run(250);
    expect(b.player.t).toBe(7);
    b.engine.applyRemote(b.remote({ pos: 40, playing: true, at: b.clock.wall + 210, start: note() }));
    expect(b.player.log).toEqual(["seek:40.00", "play"]);
    expect(v2of(b).last).toMatchObject({ kind: "resume", seekTo: null, miss: expect.closeTo(-0.04, 9) });
    starts(b, 900);
    b.run(3000);
    expect(b.published).toEqual([]);
    // a phone of another version (no note) starts from what its player still shows, so this one places itself, as before R5
    const c = pausedRoom(V2, new LateP());
    c.engine.applyRemote(c.remote({ pos: 40, playing: false }));
    c.run(250);
    c.engine.applyRemote(c.remote({ pos: 40, playing: true, at: c.clock.wall + 210 }));
    expect(c.player.log).toEqual(["seek:40.00", "seek:40.54", "play"]);

    // +10 s twice: the second counts from where the first one goes; the default mode is as it was
    const twice = (extra: Partial<EngineOptions>) => {
      const r = pausedRoom(extra, new LateP());
      r.engine.seekBy(10);
      r.engine.seekBy(10);
      return r.published.map((x) => x.pos);
    };
    expect(twice(V2)).toEqual([17, 27]);
    expect(twice({})).toEqual([17, 17]);

    // the other phone goes to 40 s and back before 40 s has shown here: this one goes back too
    const there = (extra: Partial<EngineOptions>) => {
      const r = pausedRoom(extra, new LateP());
      r.engine.applyRemote(r.remote({ pos: 40, playing: false }));
      r.engine.applyRemote(r.remote({ pos: 7, playing: false, at: r.clock.wall + 1 }));
      return r.player.log;
    };
    expect(there(V2)).toEqual(["seek:40.00", "seek:7.00"]);
    expect(there({})).toEqual(["seek:40.00"]);

    // from there it goes on to 60 s: a seek of 20 s, whatever YouTube still shows
    const further = pausedRoom(V2, new LateP());
    further.engine.applyRemote(further.remote({ pos: 40, playing: false }));
    further.engine.applyRemote(further.remote({ pos: 60, playing: false, at: further.clock.wall + 1 }));
    expect(v2of(further).seek).toMatchObject({ type: "room", dist: 20 });

    // a seek to where the player stands has nothing to load: Play takes where the user dragged it right after
    const same = pausedRoom(V2);
    same.engine.seekTo(7);
    same.player.t = 100;
    same.engine.play();
    expect(same.published.at(-1)).toMatchObject({ playing: true, pos: 100 });
  });

  it("our own Play over a paused seek that still loads: Pause, +10 s and Play again count from where the player was sent", () => {
    /** +33 s and Play at once; the player buffers, and the page still reads 7 s */
    const loads = () => {
      const r = pausedRoom(V2, new SlowP());
      r.engine.seekTo(40);
      r.engine.play();
      r.player.st = PS.BUFFERING;
      r.engine.onPlayerState(PS.BUFFERING);
      r.pass(300);
      expect(r.player.t).toBe(7);
      return r;
    };
    const paused = loads();
    paused.engine.pause();
    expect(paused.published.at(-1)).toMatchObject({ playing: false, pos: 40 });
    paused.run(500);
    paused.engine.play();
    expect(paused.published.at(-1)).toMatchObject({ playing: true, pos: 40 });
    paused.engine.pause();
    paused.run(1000);
    paused.player.loaded(); // it shows, seconds later: that is no scrub
    paused.run(1000);
    expect(paused.published.map((x) => x.pos)).toEqual([40, 40, 40, 40, 40]);
    expect(paused.player.t).toBe(40);

    const on = loads();
    on.engine.seekBy(10);
    expect(on.published.at(-1)).toMatchObject({ playing: true, pos: 50 });

    // a load of 2.5 s: the new time shows while the player still buffers, 2.3 s behind the room, before it plays
    const long = loads();
    long.run(2000);
    long.player.loaded();
    long.run(250);
    long.player.st = PS.PLAYING;
    long.engine.onPlayerState(PS.PLAYING);
    long.run(4000);
    expect(long.published).toHaveLength(2); // the seek and the play: nobody scrubbed
    expect(long.engine.debugInfo().corrections).toBe(1); // over 1 s late: the drift correction first, then it is told
    expect(long.announced).toHaveLength(1);

    // a drag on YouTube's controls is one all the same
    const drag = loads();
    drag.run(500);
    drag.player.t = 200;
    drag.run(250);
    expect(drag.published.at(-1)).toMatchObject({ playing: true, pos: expect.closeTo(200, 0) });
    expect(drag.published).toHaveLength(3);

    // ... and it ends the seek of ours that was loading, however near it stays to where that one began:
    // what comes next counts from where the user went, not from where that seek was going
    for (const [act, pos] of [
      [(r: Rig) => r.engine.play(), 20],
      [(r: Rig) => r.engine.seekBy(10), 30],
    ] as const) {
      const near = pausedRoom(V2);
      near.engine.seekTo(200);
      near.player.t = 7; // YouTube still shows the old time
      near.run(500);
      near.player.t = 20;
      near.run(250);
      act(near);
      expect(near.published.map((x) => x.pos)).toEqual([200, 20, pos]);
    }

    // a new video while it loads: nothing of that seek is left, +10 s counts from the new video's own time
    const next = pausedRoom(V2, new LateP());
    next.engine.seekTo(200);
    next.engine.load("abcdefghijk");
    next.player.st = PS.BUFFERING;
    next.engine.seekBy(10);
    expect(next.published.at(-1)).toMatchObject({ videoId: "abcdefghijk", pos: 10 });
  });

  it("+10 s tapped twice in the paused room: the first place may show before the second, and neither is a scrub; what the user drags is", () => {
    /** both taps while YouTube still shows 7 s */
    const taps = (n = 2) => {
      const r = pausedRoom(V2);
      for (let i = 0; i < n; i++) {
        r.engine.seekBy(10);
        r.player.t = 7;
        r.run(250);
      }
      expect(r.published.map((x) => x.pos)).toEqual([17, 27, 37].slice(0, n));
      r.published.length = 0;
      return r;
    };
    const shows = (r: Rig, ...ts: number[]) => {
      for (const t of ts) {
        r.player.t = t;
        r.run(250);
      }
      r.run(1500);
      return r.published.map((x) => x.pos);
    };
    expect(shows(taps(), 17, 27)).toEqual([]);
    expect(shows(taps(3), 17, 27, 37)).toEqual([]);
    expect(shows(taps(3), 27, 37)).toEqual([]); // the first one never showed
    // the user drags away while the second one loads, before or after the first one has shown
    expect(shows(taps(), 60)).toEqual([60]);
    expect(shows(taps(), 17, 60)).toEqual([60]);
    // each place is excused once: back to the first tap's place, or to where it all began, is the user's
    expect(shows(taps(), 17, 27, 17)).toEqual([17]);
    expect(shows(taps(3), 17, 27, 17)).toEqual([17]);
    expect(shows(taps(3), 27, 17)).toEqual([17]);
    expect(shows(taps(), 17, 7)).toEqual([7]);
    // Play while the first one shows: from where both taps go
    const on = taps();
    on.player.t = 17;
    on.run(250);
    on.engine.play();
    expect(on.published.map((x) => x.pos)).toEqual([27]);
    // the other phone's two taps, close together, on this one
    const other = pausedRoom(V2);
    for (const pos of [17, 27]) {
      other.engine.applyRemote(other.remote({ pos, playing: false }));
      other.player.t = 7;
      other.run(250);
    }
    expect(shows(other, 17, 27)).toEqual([]);
    expect(other.player.log).toEqual(["seek:17.00", "seek:27.00"]);
  });

  it("+10 s tapped three times while playing: each counts from where the last one goes, and none is broadcast as a scrub on the way", () => {
    const taps = (extra: Partial<EngineOptions>) => {
      const r = pausedRoom(extra, new LateP());
      r.engine.play();
      starts(r, 250);
      r.run(3000);
      const from = r.player.t;
      r.published.length = 0;
      r.engine.seekBy(10);
      r.player.st = PS.BUFFERING; // which brings the new time
      r.engine.onPlayerState(PS.BUFFERING);
      r.pass(150);
      // the next two show only once they have loaded: until then the player still says where the first one went
      r.engine.seekBy(10);
      r.run(250);
      r.engine.seekBy(10);
      r.run(250);
      r.player.loaded();
      r.player.st = PS.PLAYING;
      r.engine.onPlayerState(PS.PLAYING);
      r.run(1000);
      return r.published.map((x) => Math.round((x.pos - from) * 100) / 100);
    };
    // 0.25 s: every seek while playing aims ahead by the time it is expected to take
    expect(taps(V2)).toEqual([10, 20.25, 30.5]);
    // the default mode is as it was: the step on the way goes out as a scrub, and the third tap counts from there
    expect(taps({})).toEqual([10, 20.25, 10.25, 20.25]);
  });

  it("only while the old time shows: once it has loaded, changed state, or on a new player, the shown time counts", () => {
    /** Play after a seek to 40 whose player shows 7 again, for whatever reason */
    const from = (between: (r: ReturnType<typeof pausedRoom<LateP>>) => void) => {
      const r = pausedRoom(V2, new LateP());
      r.engine.seekTo(40);
      between(r);
      r.engine.play();
      return r.published.at(-1)!.pos;
    };
    expect(from(() => undefined)).toBe(40);
    // it loaded, then the user scrubbed back to the very same place, before a tick could see that
    expect(
      from((r) => {
        r.player.loaded();
        r.run(250);
        r.player.t = 7;
      }),
    ).toBe(7);
    // a PAUSED that was on its way before the seek still brings the old time
    expect(from((r) => r.engine.onPlayerState(PS.PAUSED))).toBe(40);
    // it plays: the time is its own
    expect(from((r) => r.engine.onPlayerState(PS.PLAYING))).toBe(7);
    // 0.9 s back, and that still loads 1.5 s later: a paused player has not moved on, so it is no player that went there and on
    const back = pausedRoom(V2, new LateP());
    back.engine.seekTo(6.1);
    back.run(1500);
    expect(back.player.log).toEqual(["seek:6.10"]);
    back.engine.play();
    expect(back.published.at(-1)!.pos).toBe(6.1);
    // YouTube ignores a seek now and then: after 5 s this one is not waited for any more
    expect(from((r) => r.pass(4999))).toBe(40);
    expect(from((r) => r.pass(5000))).toBe(7);
    // a new player in its place, the room moved back meanwhile
    expect(
      from((r) => {
        r.engine.detach();
        r.engine.applyRemote(r.remote({ pos: 7, playing: false, at: r.clock.wall + 5 }));
        const fresh = new LateP();
        fresh.id = VID;
        fresh.st = PS.PAUSED;
        fresh.t = 7;
        r.engine.attach(fresh);
        expect(fresh.log).toEqual([]);
      }),
    ).toBe(7);
  });

  it("the engine's own start seek is not taken for the user's scrub, however far ahead it aims; every real scrub is", () => {
    /** paused at `at`; this phone has learned that a start with a seek takes 2.2 s; the room's play comes 2 s further on */
    const slow = (extra: Partial<EngineOptions> = V2) => {
      const r = pausedRoom(extra);
      r.engine.applyRemote(r.remote({ pos: 12, playing: true }));
      starts(r, 2200);
      r.run(3000);
      r.engine.applyRemote(r.remote({ pos: r.player.t, playing: false }));
      r.run(1500);
      expect(v2of(r).leads.resumeSeek).toBeCloseTo(2.2, 9);
      r.player.log.length = 0;
      const at = r.player.t + 2;
      const t0 = r.clock.wall;
      r.engine.applyRemote(r.remote({ pos: at, playing: true, start: note() }));
      expect(r.player.log).toEqual([`seek:${(at + 2.2).toFixed(2)}`, "play"]);
      r.player.st = PS.BUFFERING;
      r.engine.onPlayerState(PS.BUFFERING);
      return { r, at, t0 };
    };
    const quiet = slow();
    quiet.r.run(2000);
    quiet.r.pass(200);
    quiet.r.player.st = PS.PLAYING;
    quiet.r.engine.onPlayerState(PS.PLAYING);
    quiet.r.run(3000);
    expect(quiet.r.published).toEqual([]); // it was 1.95 s ahead of the room while it loaded: not a scrub
    expect(quiet.r.player.log).toHaveLength(2);

    // it starts early, so 1.9 s ahead of the room, and says PAUSED for a moment while a tick passes: still our seek
    const glitch = slow();
    glitch.r.pass(300);
    glitch.r.player.st = PS.PLAYING;
    glitch.r.engine.onPlayerState(PS.PLAYING);
    glitch.r.pass(50);
    glitch.r.player.st = PS.PAUSED;
    glitch.r.engine.onPlayerState(PS.PAUSED);
    glitch.r.pass(150);
    glitch.r.engine.tick(); // waits: that may be the user's pause
    glitch.r.pass(100);
    glitch.r.player.st = PS.PLAYING;
    glitch.r.engine.onPlayerState(PS.PLAYING);
    glitch.r.pass(150);
    expect(glitch.r.player.t - glitch.r.engine.debugInfo().room!).toBeGreaterThan(1.5);
    glitch.r.engine.tick();
    expect(glitch.r.published).toEqual([]);

    // the page was busy: no tick saw the seek until the player had moved on for 1.5 s
    const busy = slow();
    busy.r.pass(100);
    busy.r.player.st = PS.PLAYING;
    busy.r.engine.onPlayerState(PS.PLAYING);
    busy.r.pass(1500);
    expect(busy.r.player.t - busy.r.engine.debugInfo().room!).toBeGreaterThan(1.5);
    busy.r.engine.tick();
    expect(busy.r.published).toEqual([]);

    // a slow network: the seek has not loaded for 8 s, and the old time shows all along; then only the drift is corrected
    const heavy = pausedRoom(V2, new LateP());
    heavy.engine.applyRemote(heavy.remote({ pos: 40, playing: true, start: note() }));
    expect(heavy.player.log).toEqual(["seek:40.75", "play"]);
    heavy.player.t = 7;
    heavy.player.st = PS.BUFFERING;
    heavy.engine.onPlayerState(PS.BUFFERING);
    heavy.run(8000);
    heavy.player.t = 40.75;
    heavy.player.st = PS.PLAYING;
    heavy.engine.onPlayerState(PS.PLAYING);
    heavy.run(500);
    expect(heavy.published).toEqual([]);
    expect(heavy.player.log.slice(2)).toEqual([expect.stringMatching(/^seek:48\./)]);
    expect(heavy.engine.debugInfo().corrections).toBe(1);

    // the user scrubs elsewhere while it loads
    const away = slow();
    away.r.run(250);
    away.r.player.t = 100;
    away.r.run(250);
    expect(away.r.published).toHaveLength(1);
    expect(away.r.published[0].pos).toBeCloseTo(100, 0);

    // or before a tick has seen the engine's seek at all
    const first = slow();
    first.r.player.t = 100;
    first.r.run(250);
    expect(first.r.published).toHaveLength(1);

    // paused, the other phone's seek to 200 still loading here: the user drags a little further than that
    for (const to of [202, 201.6]) {
      const drag = pausedRoom(V2);
      drag.engine.applyRemote(drag.remote({ pos: 200, playing: false }));
      drag.player.t = 7; // YouTube still shows the old time
      drag.run(1000);
      expect(drag.player.log).toEqual(["seek:200.00"]);
      drag.player.t = to;
      drag.run(3000);
      expect(drag.published.map((x) => x.pos)).toEqual([to]);
      expect(drag.player.log).toHaveLength(1);
    }

    // it plays; 4 s after its seek the user goes back to near where that went: a scrub like any other
    const back = slow();
    back.r.run(2000);
    back.r.player.st = PS.PLAYING;
    back.r.engine.onPlayerState(PS.PLAYING);
    back.r.run(2000);
    expect(back.r.published).toEqual([]);
    back.r.player.t = back.at + 1.5;
    back.r.run(250);
    expect(back.r.published).toHaveLength(1);
    expect(back.r.published[0].pos).toBeCloseTo(back.at + 1.75, 6);

    // more of the user's scrubs within 5 s of a seek of ours that already shows: each is one, wherever it goes
    const scrub = (playing: boolean, first: (r: Rig) => void, wait: number, by: (r: Rig) => number) => {
      const r = pausedRoom(V2);
      r.engine.applyRemote(r.remote({ pos: 100, playing: false }));
      r.run(6000);
      if (playing) {
        r.engine.play();
        starts(r, 250);
        r.run(6000);
      }
      first(r);
      r.run(wait);
      r.published.length = 0;
      r.player.log.length = 0;
      const to = by(r);
      r.player.t = to;
      r.run(250);
      return [r.published.length, Math.abs((r.published[0]?.pos ?? 0) - to) <= 0.25, r.player.log.length];
    };
    const kept = [1, true, 0]; // broadcast once, from where it went, and this player is not sent back
    // paused: the other phone goes to 200, 3 s later the user here drags to 203; +10 s, 2.5 s later to 113
    expect(scrub(false, (r) => void r.engine.applyRemote(r.remote({ pos: 200, playing: false })), 3000, () => 203)).toEqual(kept);
    expect(scrub(false, (r) => r.engine.seekBy(10), 2500, () => 113)).toEqual(kept);
    // playing: +10 s, then YouTube's own double tap 1.5 s later: on by 10, or back by 10
    expect(scrub(true, (r) => r.engine.seekBy(10), 1500, (r) => r.player.t + 10)).toEqual(kept);
    expect(scrub(true, (r) => r.engine.seekBy(10), 2000, (r) => r.player.t - 10)).toEqual(kept);
    // to 200, and 4.5 s later back by 3.5 s: 1 s from where that seek went
    expect(scrub(true, (r) => r.engine.seekTo(200), 4500, (r) => r.player.t - 3.5)).toEqual(kept);

    // +60 s and Pause at once, the page still showing the old time: when the new one shows, the
    // room goes there, as in the default mode
    const both = [V2, {}].map((extra) => {
      const r = pausedRoom(extra);
      r.engine.play();
      starts(r, 250);
      r.run(3000);
      const old = r.player.t;
      r.engine.seekBy(60);
      r.player.t = old;
      r.engine.pause();
      expect(r.published.at(-1)).toMatchObject({ playing: false, pos: old });
      r.player.t = old + 60.25;
      r.run(250);
      return [r.published.length, r.published.at(-1)!.playing, r.published.at(-1)!.pos - old];
    });
    expect(both).toEqual([
      [4, false, expect.closeTo(60.25, 9)],
      [4, false, expect.closeTo(60.25, 9)],
    ]);
  });
});
