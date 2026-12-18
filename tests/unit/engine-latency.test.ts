import { describe, expect, it } from "vitest";
import {
  LATENCY,
  PS,
  SyncEngine,
  TUNING,
  type EngineOptions,
  type PlaybackState,
  type PlayerAdapter,
} from "../../src/lib/sync/engine";

/** Minimal player: state is set by the test, commands are logged. */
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

function rig(extra: Partial<EngineOptions> = {}) {
  const clock = { wall: 1_700_000_000_000, mono: 10_000 };
  const timers: { at: number; fn: () => void }[] = [];
  const published: PlaybackState[] = [];
  const player = new P();
  let n = 0;
  const engine = new SyncEngine({
    device: "dev-a",
    slot: "yigit",
    now: () => clock.wall,
    mono: () => clock.mono,
    newId: () => `a-${++n}`,
    publish: (s) => published.push(s),
    schedule: (fn: () => void, ms: number) => timers.push({ at: clock.mono + ms, fn }),
    ...extra,
  } as ConstructorParameters<typeof SyncEngine>[0]);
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
  const remote = (p: Partial<PlaybackState>): PlaybackState => ({
    videoId: VID,
    playing: false,
    pos: 0,
    at: clock.wall,
    eventId: `r-${Math.random().toString(36).slice(2)}`,
    by: "zumra",
    device: "dev-b",
    ...p,
  });
  engine.attach(player);
  return { clock, engine, player, published, pass, run, remote };
}

/** a room that was paused at 7 s on a video both have played before */
function pausedRoom(extra: Partial<EngineOptions> = {}) {
  const r = rig(extra);
  r.engine.applyRemote(r.remote({ pos: 7, playing: false }));
  r.player.st = PS.PAUSED;
  r.run(3000);
  r.player.log.length = 0;
  return r;
}

function playingRoom() {
  const r = rig();
  r.engine.applyRemote(r.remote({ pos: 0, playing: true }));
  r.engine.onPlayerState(PS.PLAYING);
  r.run(3000);
  r.player.log.length = 0;
  return r;
}

describe("latency fixes", () => {
  it("P1: play on YouTube's controls while the room is paused survives its BUFFERING phase", () => {
    const { engine, player, published, run } = pausedRoom();
    player.st = PS.BUFFERING; // the user tapped YouTube's play; the video buffers first
    engine.onPlayerState(PS.BUFFERING);
    run(750); // three ticks while it buffers
    expect(player.log).not.toContain("pause");
    player.st = PS.PLAYING;
    engine.onPlayerState(PS.PLAYING);
    expect(published.at(-1)?.playing).toBe(true);
  });

  it("P1: a BUFFERING the engine did not ask for is still stopped when nobody started it (stray play)", () => {
    const { engine, player, run } = pausedRoom();
    player.st = PS.PLAYING; // e.g. a late echo turned into playback, no BUFFERING event seen
    run(500);
    expect(player.log).toContain("pause");
    expect(engine.shared?.playing).toBe(false);
  });

  it("P2: a pause on YouTube's controls is broadcast when the window ends, not at the next tick", () => {
    const { engine, player, published, pass } = playingRoom();
    player.st = PS.PAUSED;
    engine.onPlayerState(PS.PAUSED);
    pass(TUNING.pauseConfirmMs + 5); // no tick happens meanwhile
    expect(published.at(-1)?.playing).toBe(false);
  });

  it("P2: a scrub's short PAUSED is still not broadcast", () => {
    const { engine, player, published, pass } = playingRoom();
    player.st = PS.PAUSED;
    engine.onPlayerState(PS.PAUSED);
    pass(250);
    player.st = PS.PLAYING;
    engine.onPlayerState(PS.PLAYING);
    pass(1000);
    expect(published.filter((s) => !s.playing)).toHaveLength(0);
  });

  it("P3b (optional): a steady 0.7 s lag is corrected once, seeking ahead by the expected rebuffer", () => {
    const saved = LATENCY.drift;
    LATENCY.drift = true;
    try {
      p3b();
    } finally {
      LATENCY.drift = saved;
    }
  });

  function p3b() {
    const { player, run } = playingRoom();
    player.t -= 0.7; // a stall left this phone 0.7 s behind
    run(1500);
    const seeks = player.log.filter((x) => x.startsWith("seek:"));
    expect(seeks).toHaveLength(1);
    player.t -= 0.9; // a slow phone keeps falling behind
    run(3000); // a cooldown prevents a seek storm
    expect(player.log.filter((x) => x.startsWith("seek:"))).toHaveLength(1);
    run(8000); // ...but it is corrected again once the cooldown is over
    expect(player.log.filter((x) => x.startsWith("seek:"))).toHaveLength(2);
  }

  it("P3: a sub-threshold offset (0.3 s) is left alone: no stutter for nothing", () => {
    const { player, run } = playingRoom();
    player.t -= 0.3;
    run(5000);
    expect(player.log.filter((x) => x.startsWith("seek:"))).toHaveLength(0);
  });

  it("P3a: a scrub that is still rebuffering publishes the timeline the player will follow", () => {
    const { engine, player, published, pass } = playingRoom();
    player.st = PS.BUFFERING; // the user scrubbed to 200 s on YouTube's controls
    engine.onPlayerState(PS.BUFFERING);
    player.t = 200;
    pass(100);
    engine.tick(); // the jump is seen while the player still rebuffers
    const s = published.at(-1)!;
    expect(s.playing).toBe(true);
    expect(s.pos).toBeLessThan(200); // it resumes at 200 only after the rest of its rebuffer
    expect(s.pos).toBeGreaterThan(199.5);
  });

  it("P4: a remote play starts a paused player ahead by its start latency", () => {
    const { engine, player, remote } = pausedRoom();
    engine.applyRemote(remote({ pos: 7, playing: true }));
    const i = player.log.indexOf("play");
    expect(i).toBeGreaterThan(0);
    const seek = player.log.slice(0, i).find((x) => x.startsWith("seek:"));
    expect(seek).toBeDefined();
    expect(Number(seek!.slice(5))).toBeGreaterThan(7.05);
  });

  it("P5: a remote pause moves a player that ran 0.2 s past it back onto the room's position", () => {
    const { engine, player, remote } = playingRoom();
    const at = player.t - 0.2; // the other phone paused 0.2 s earlier on the timeline
    engine.applyRemote(remote({ pos: at, playing: false }));
    expect(player.log).toEqual(["pause", `seek:${at.toFixed(2)}`]);

    // a 0.05 s difference is left alone: no seek (and no rebuffer) for nothing
    const r = playingRoom();
    r.engine.applyRemote(r.remote({ pos: r.player.t - 0.05, playing: false }));
    expect(r.player.log).toEqual(["pause"]);
  });
});

describe("P4 switch and engine reading (?debug=1)", () => {
  it("?debug=1&p4=0: a paused player is just started, by the other phone's play and by ours", () => {
    const remote = pausedRoom({ startComp: false });
    remote.engine.applyRemote(remote.remote({ pos: 7, playing: true }));
    expect(remote.player.log).toEqual(["play"]);

    const own = pausedRoom({ startComp: false });
    own.engine.play();
    expect(own.player.log).toEqual(["play"]);
    own.engine.onPlayerState(PS.PLAYING);
    // nothing to compensate with: the start latency is not learned either
    expect(own.engine.debugInfo()).toMatchObject({ startComp: false, startLead: 0.15 });
  });

  it("P4 stays on by default, and the engine's own setting wins over the module switch", () => {
    const def = pausedRoom();
    def.engine.play();
    expect(def.player.log).toEqual(["seek:7.15", "play"]);
    expect(def.engine.debugInfo().startComp).toBe(true);

    const saved = LATENCY.startComp;
    LATENCY.startComp = false;
    try {
      const forced = pausedRoom({ startComp: true });
      forced.engine.applyRemote(forced.remote({ pos: 7, playing: true }));
      expect(forced.player.log).toEqual(["seek:7.15", "play"]);
      const byModule = pausedRoom();
      byModule.engine.applyRemote(byModule.remote({ pos: 7, playing: true }));
      expect(byModule.player.log).toEqual(["play"]);
    } finally {
      LATENCY.startComp = saved;
    }
  });

  it("debugInfo reads the player and what the engine learned, and changes nothing", () => {
    const { engine, player, published, run } = playingRoom();
    const before = [...player.log];
    const info = engine.debugInfo();
    expect(info).toEqual({
      vt: player.t,
      st: PS.PLAYING,
      vid: VID,
      ev: engine.shared!.eventId,
      room: 3,
      startComp: true,
      startLead: 0.15,
      seekLead: 0.25,
      lastDrift: 0,
      corrections: 0,
    });
    expect(player.log).toEqual(before);
    expect(published).toEqual([]);

    // a stall leaves this phone 1.2 s behind: corrected once (TUNING.driftMax 1 s, 2 strikes)
    player.t -= 1.2;
    run(500);
    expect(engine.debugInfo()).toMatchObject({ corrections: 1, lastDrift: expect.closeTo(-1.2, 6) });
  });
});
