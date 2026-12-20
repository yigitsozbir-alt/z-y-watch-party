import { describe, expect, it } from "vitest";
import {
  PS,
  SYNC_V2,
  StartEstimate,
  SyncEngine,
  median,
  planStart,
  type EngineOptions,
  type PlaybackState,
  type PlayerAdapter,
  type StartLeads,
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

const VID = "dQw4w9WgXcQ";
const NOW = 1_700_000_000_000;

function rig(extra: Partial<EngineOptions> = {}) {
  const clock = { wall: NOW, mono: 10_000 };
  const timers: { at: number; fn: () => void }[] = [];
  const published: PlaybackState[] = [];
  const player = new P();
  let n = 0;
  let remotes = 0;
  const engine = new SyncEngine({
    device: "dev-a",
    slot: "yigit",
    now: () => clock.wall,
    mono: () => clock.mono,
    newId: () => `a-${++n}`,
    publish: (s) => published.push(s),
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
  return { clock, engine, player, published, pass, run, remote };
}

type Rig = ReturnType<typeof rig>;

/** a room that was paused at 7 s on a video both have played before */
function pausedRoom(extra: Partial<EngineOptions> = {}) {
  const r = rig(extra);
  r.engine.applyRemote(r.remote({ pos: 7, playing: false }));
  r.player.st = PS.PAUSED;
  r.run(3000);
  r.player.log.length = 0;
  return r;
}

const v2of = (r: Rig) => r.engine.debugInfo().v2!;

const LEADS: StartLeads = { cold: 0.8, resume: 0.25, resumeSeek: 0.75 };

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
  it("the prototype's constants: revision 1, a 300 ms threshold, w = 0 (no wait), priors from the iPhone measurements", () => {
    expect(SYNC_V2).toEqual({
      version: 1,
      startThreshold: 0.3,
      prior: { cold: 0.8, resume: 0.25, resumeSeek: 0.75 },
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
    expect(plan(PS.PAUSED, 10, room(), { lead: { cold: 0.8, resume: 0.5, resumeSeek: 1.2 } })).toEqual({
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
    expect(cold.published.at(-1)).toMatchObject({ pos: 7, at: now + 800 });
    expect(v2of(cold).last).toEqual({ by: "own", kind: "cold", seekTo: 7, miss: null, lead: 0.8 });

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
    expect(r.player.log).toEqual(["seek:7.80", "play"]);
    expect(v2of(r).last).toMatchObject({ by: "remote", kind: "cold", seekTo: expect.closeTo(7.8, 9), miss: null });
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
    expect(v2of(r)).toMatchObject({ leads: { cold: 0.8, resume: 0.3, resumeSeek: 0.75 }, samples: { cold: 0, resume: 1, resumeSeek: 0 } });

    // the room pauses; this phone ends up 0.8 s off; the room's play needs a seek: 900 ms
    r.engine.applyRemote(r.remote({ pos: r.player.t, playing: false }));
    r.player.t += 0.8;
    r.engine.applyRemote(r.remote({ pos: r.player.t - 0.8, playing: true }));
    expect(r.player.log.at(-2)).toMatch(/^seek:/);
    r.pass(900);
    r.engine.onPlayerState(PS.PLAYING);
    expect(v2of(r)).toMatchObject({ leads: { cold: 0.8, resume: 0.3, resumeSeek: 0.9 }, samples: { cold: 0, resume: 1, resumeSeek: 1 } });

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
    const none = { cold: 0, resume: 0, resumeSeek: 0 };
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
    const none = { cold: 0, resume: 0, resumeSeek: 0 };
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
    expect(v2.info.v2).toMatchObject({ version: 1, threshold: 0.3, samples: { cold: 1, resume: 1, resumeSeek: 1 } });
  });
});
