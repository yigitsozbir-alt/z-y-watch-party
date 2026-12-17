import { describe, expect, it } from "vitest";
import {
  PS,
  SyncEngine,
  TUNING,
  expectedPosition,
  isNewer,
  type PlaybackState,
  type PlayerAdapter,
} from "../../src/lib/sync/engine";

class FakePlayer implements PlayerAdapter {
  st: number = PS.UNSTARTED;
  t = 0;
  id: string | null = null;
  dur = 600;
  blocked = false;
  log: string[] = [];
  ready() {
    return true;
  }
  loadVideo(id: string, start: number, autoplay: boolean) {
    this.log.push(`load:${id}@${start.toFixed(1)}:${autoplay ? "auto" : "cue"}`);
    this.id = id;
    this.t = start;
    this.st = autoplay && !this.blocked ? PS.PLAYING : PS.CUED;
  }
  play() {
    this.log.push("play");
    if (this.blocked) return;
    this.st = PS.PLAYING;
  }
  pause() {
    this.log.push("pause");
    if (this.st === PS.PLAYING || this.st === PS.BUFFERING) this.st = PS.PAUSED;
  }
  seek(t: number) {
    this.log.push(`seek:${t.toFixed(1)}`);
    this.t = t;
    if ((this.st === PS.CUED || this.st === PS.UNSTARTED) && !this.blocked) this.st = PS.PLAYING;
  }
  currentTime() {
    return this.t;
  }
  duration() {
    return this.dur;
  }
  state() {
    return this.st;
  }
  videoId() {
    return this.id;
  }
  advance(sec: number) {
    if (this.st === PS.PLAYING) this.t = Math.min(this.dur, this.t + sec);
  }
}

const VID = "dQw4w9WgXcQ";
const VID2 = "9bZkp7q19f0";

function setup(opts: { slot?: string; device?: string; skewMs?: number } = {}) {
  const clock = { wall: 1_700_000_000_000, mono: 10_000, hidden: false };
  const published: PlaybackState[] = [];
  let n = 0;
  const engine = new SyncEngine({
    device: opts.device ?? "dev-a",
    slot: opts.slot ?? "yigit",
    now: () => clock.wall + (opts.skewMs ?? 0),
    mono: () => clock.mono,
    newId: () => `${opts.device ?? "dev-a"}-evt-${++n}`,
    publish: (s) => published.push(s),
    hidden: () => clock.hidden,
  });
  const player = new FakePlayer();
  /** advance both clocks and the player's media time */
  const pass = (ms: number) => {
    clock.wall += ms;
    clock.mono += ms;
    player.advance(ms / 1000);
  };
  /** run the engine's 250 ms tick for `ms` */
  const run = (ms: number) => {
    for (let i = 0; i < ms / 250; i++) {
      pass(250);
      engine.tick();
    }
  };
  return { clock, engine, player, published, pass, run };
}

function remote(partial: Partial<PlaybackState> & { at: number }): PlaybackState {
  return {
    videoId: VID,
    playing: false,
    pos: 0,
    eventId: `remote-${Math.random().toString(36).slice(2)}`,
    by: "zumra",
    device: "dev-b",
    ...partial,
  };
}

describe("player readiness", () => {
  it("reports ready only while a ready player is attached, so the UI can disable controls", () => {
    const { engine, player } = setup();
    const seen: boolean[] = [];
    const e2 = new SyncEngine({
      device: "d",
      slot: "yigit",
      now: () => 1,
      newId: () => "x",
      publish: () => {},
      onChange: (s) => seen.push(s.ready),
    });
    expect(engine.snapshot().ready).toBe(false);
    engine.attach(player);
    expect(engine.snapshot().ready).toBe(true);
    engine.detach();
    expect(engine.snapshot().ready).toBe(false);
    // attach/detach notify the UI
    e2.attach(player);
    e2.detach();
    expect(seen).toEqual([true, false]);
  });
});

describe("pure helpers", () => {
  it("expectedPosition advances only while playing", () => {
    const s = remote({ at: 1000, pos: 10, playing: true });
    expect(expectedPosition(s, 4000)).toBeCloseTo(13);
    expect(expectedPosition({ ...s, playing: false }, 4000)).toBe(10);
    expect(expectedPosition(s, 500)).toBe(10); // clock behind: never negative elapsed
  });

  it("isNewer orders by timestamp then event id", () => {
    const a = remote({ at: 2000, eventId: "a" });
    const b = remote({ at: 1000, eventId: "b" });
    expect(isNewer(a, b)).toBe(true);
    expect(isNewer(b, a)).toBe(false);
    expect(isNewer(remote({ at: 5, eventId: "b" }), remote({ at: 5, eventId: "a" }))).toBe(true);
    expect(isNewer(a, null)).toBe(true);
  });
});

describe("applying remote state", () => {
  it("loads the video at the expected position and plays", () => {
    const { engine, player, clock } = setup();
    engine.attach(player);
    engine.applyRemote(remote({ at: clock.wall - 5000, pos: 20, playing: true }));
    expect(player.id).toBe(VID);
    expect(player.t).toBeCloseTo(25, 0);
    expect(player.st).toBe(PS.PLAYING);
  });

  it("drops duplicates, own echoes and older states", () => {
    const { engine, player, clock } = setup();
    engine.attach(player);
    const s1 = remote({ at: clock.wall, pos: 5 });
    expect(engine.applyRemote(s1)).toBe(true);
    expect(engine.applyRemote({ ...s1 })).toBe(false); // same event id
    expect(engine.applyRemote(remote({ at: clock.wall + 10, device: "dev-a" }))).toBe(false); // own echo
    expect(engine.applyRemote(remote({ at: clock.wall - 1000, pos: 99 }))).toBe(false); // older
    expect(engine.shared?.pos).toBe(5);
  });

  it("rejects malformed payloads", () => {
    const { engine } = setup();
    expect(engine.applyRemote({ videoId: "x", playing: true })).toBe(false);
    expect(engine.applyRemote(null)).toBe(false);
    expect(engine.applyRemote(remote({ at: Number.NaN }))).toBe(false);
  });

  it("clamps timestamps from the future (bad device clock)", () => {
    const { engine, player, clock } = setup();
    engine.attach(player);
    engine.applyRemote(remote({ at: clock.wall + 60_000, pos: 10, playing: true }));
    expect(engine.shared!.at).toBe(clock.wall);
  });

  it("a clamped future event arriving again (db refetch) is not re-applied", () => {
    const { engine, player, clock, pass } = setup();
    engine.attach(player);
    const future = remote({ at: clock.wall + 60_000, pos: 10, playing: true });
    expect(engine.applyRemote(future, "broadcast")).toBe(true);
    pass(5000);
    const seeksBefore = player.log.length;
    expect(engine.applyRemote({ ...future }, "db")).toBe(false);
    expect(player.log.length).toBe(seeksBefore);
  });

  it("re-cues instead of seeking when paused on a cued video (seekTo would start playback)", () => {
    const { engine, player, clock, pass } = setup();
    engine.attach(player);
    engine.applyRemote(remote({ at: clock.wall, pos: 0, playing: false }));
    expect(player.st).toBe(PS.CUED);
    pass(3000);
    engine.applyRemote(remote({ at: clock.wall, pos: 42, playing: false }));
    expect(player.st).toBe(PS.CUED);
    expect(player.log.at(-1)).toBe(`load:${VID}@42.0:cue`);
  });
});

describe("echo and loop prevention", () => {
  it("does not re-broadcast player callbacks caused by applying a remote state", () => {
    const { engine, player, clock, published, run } = setup();
    engine.attach(player);
    engine.applyRemote(remote({ at: clock.wall, pos: 0, playing: true }));
    engine.onPlayerState(PS.BUFFERING);
    engine.onPlayerState(PS.PLAYING);
    run(3000);
    engine.applyRemote(remote({ at: clock.wall, pos: player.t, playing: false }));
    engine.onPlayerState(PS.PAUSED);
    run(3000);
    expect(published).toHaveLength(0);
  });

  it("late player callbacks from before a remote pause do not echo back as play", () => {
    const { engine, player, clock, published, run } = setup();
    engine.attach(player);
    engine.applyRemote(remote({ at: clock.wall, pos: 0, playing: true }));
    engine.onPlayerState(PS.PLAYING);
    run(3000);
    engine.applyRemote(remote({ at: clock.wall, pos: player.t, playing: false }));
    // YouTube delivers a stale PLAYING (queued before pauseVideo took effect), then PAUSED
    engine.onPlayerState(PS.PLAYING);
    engine.onPlayerState(PS.PAUSED);
    run(3000);
    expect(published).toHaveLength(0);
    expect(engine.shared!.playing).toBe(false);
  });

  it("local play publishes exactly one event with a unique id", () => {
    const { engine, player, clock, published, run } = setup();
    engine.attach(player);
    engine.applyRemote(remote({ at: clock.wall, pos: 3, playing: false }));
    run(2000);
    engine.play();
    engine.onPlayerState(PS.BUFFERING);
    engine.onPlayerState(PS.PLAYING);
    run(3000);
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({ playing: true, videoId: VID, by: "yigit", device: "dev-a" });
    expect(published[0].pos).toBeCloseTo(3, 0);
  });

  it("two engines on a shared bus converge after simultaneous actions", () => {
    const A = setup({ device: "A", slot: "yigit" });
    const B = setup({ device: "B", slot: "zumra" });
    A.engine.attach(A.player);
    B.engine.attach(B.player);
    const start = remote({ at: A.clock.wall, pos: 0, playing: false, device: "seed" });
    A.engine.applyRemote(start);
    B.engine.applyRemote(start);
    A.run(1500);
    B.run(1500);
    // both act "at the same time", messages cross on the wire
    A.engine.play();
    B.clock.wall = A.clock.wall + 3; // B's action is 3 ms later
    B.engine.seekTo(100);
    const fromA = A.published.at(-1)!;
    const fromB = B.published.at(-1)!;
    A.engine.applyRemote(fromB);
    B.engine.applyRemote(fromA);
    expect(A.engine.shared!.eventId).toBe(B.engine.shared!.eventId);
    expect(A.engine.shared!.eventId).toBe(fromB.eventId);
  });
});

describe("intent from the YouTube controls", () => {
  function playingRoom() {
    const ctx = setup();
    ctx.engine.attach(ctx.player);
    ctx.engine.applyRemote(remote({ at: ctx.clock.wall, pos: 0, playing: true }));
    ctx.engine.onPlayerState(PS.PLAYING);
    ctx.run(3000);
    return ctx;
  }

  it("a pause on the YouTube controls is broadcast once confirmed", () => {
    const { engine, player, published, run } = playingRoom();
    player.st = PS.PAUSED;
    engine.onPlayerState(PS.PAUSED);
    expect(published).toHaveLength(0); // not yet: could be a scrub glitch
    run(750);
    expect(published).toHaveLength(1);
    expect(published[0].playing).toBe(false);
    expect(published[0].pos).toBeCloseTo(player.t, 1);
  });

  it("a pause on the YouTube controls right after the partner's seek is not undone", () => {
    const { engine, player, clock, published, run } = playingRoom();
    engine.applyRemote(remote({ at: clock.wall, pos: 100, playing: true })); // partner scrubbed
    run(250); // our seek has landed; the engine is still settling
    player.st = PS.PAUSED;
    engine.onPlayerState(PS.PAUSED);
    run(1000);
    expect(published.at(-1)?.playing).toBe(false);
    expect(player.st).toBe(PS.PAUSED);
  });

  it("a play that stalls into PAUSED while settling is not taken for the user's pause", () => {
    const { engine, player, clock, published, run } = setup();
    engine.attach(player);
    engine.applyRemote(remote({ at: clock.wall, pos: 10, playing: false }));
    run(3000);
    player.blocked = true;
    engine.applyRemote(remote({ at: clock.wall, pos: 10, playing: true })); // partner pressed play
    engine.onPlayerState(PS.BUFFERING); // iOS tries, then gives up without a gesture
    player.st = PS.PAUSED;
    engine.onPlayerState(PS.PAUSED);
    run(1000);
    expect(published).toHaveLength(0);
  });

  it("the old video stopping while a new one loads is not taken for a pause", () => {
    const { engine, player, clock, published, run } = setup();
    engine.attach(player);
    engine.applyRemote(remote({ at: clock.wall, pos: 40, playing: true }));
    engine.onPlayerState(PS.PLAYING);
    run(3000);
    player.blocked = true; // the new video will not start without a tap
    engine.applyRemote(remote({ at: clock.wall, videoId: VID2, pos: 0, playing: true }));
    player.st = PS.PAUSED; // the old video stops
    engine.onPlayerState(PS.PAUSED);
    run(2750);
    expect(published).toHaveLength(0);
  });

  it("a short pause while scrubbing is not broadcast as a pause", () => {
    const { engine, player, published, run } = playingRoom();
    player.st = PS.PAUSED;
    engine.onPlayerState(PS.PAUSED);
    run(250); // one tick while still paused
    player.st = PS.PLAYING;
    engine.onPlayerState(PS.PLAYING);
    run(1000);
    expect(published.filter((p) => !p.playing)).toHaveLength(0);
  });

  it("a pause caused by backgrounding the page is not broadcast", () => {
    const { engine, player, published, run, clock } = playingRoom();
    player.st = PS.PAUSED;
    engine.onPlayerState(PS.PAUSED);
    clock.hidden = true;
    engine.onHidden();
    run(5000);
    clock.hidden = false;
    engine.resync();
    run(2000);
    expect(published).toHaveLength(0);
    expect(player.st).toBe(PS.PLAYING); // rejoined the room
  });

  it("play on the YouTube controls is broadcast", () => {
    const { engine, player, clock, published, run } = setup();
    engine.attach(player);
    engine.applyRemote(remote({ at: clock.wall, pos: 7, playing: false }));
    run(3000);
    player.st = PS.PLAYING;
    engine.onPlayerState(PS.PLAYING);
    expect(published).toHaveLength(1);
    expect(published[0].playing).toBe(true);
  });

  it("a scrub right after our own play is broadcast, not snapped back", () => {
    const { engine, player, clock, published, run } = setup();
    engine.attach(player);
    engine.applyRemote(remote({ at: clock.wall, pos: 30, playing: false }));
    run(3000);
    engine.play(); // our button: the player is still settling
    run(250);
    player.t = 200; // the user drags YouTube's progress bar meanwhile
    run(250);
    expect(published.at(-1)!.pos).toBeGreaterThan(199);
    expect(published.at(-1)!.playing).toBe(true);
    run(3000);
    expect(player.t).toBeGreaterThan(200);
    expect(Math.abs(player.t - expectedPosition(engine.shared!, clock.wall))).toBeLessThan(TUNING.driftMax);
  });

  it("pressing play right after the player appears does not blind scrub detection", () => {
    const { engine, player, clock, published, run } = setup();
    engine.applyRemote(remote({ at: clock.wall, pos: 30, playing: false }));
    player.id = VID; // the player was created cued at 0
    player.st = PS.CUED;
    engine.attach(player); // attach re-cues at 30
    engine.play(); // the user presses play at once
    player.st = PS.BUFFERING; // a real player starts asynchronously
    run(250);
    player.st = PS.PLAYING;
    player.t = 200; // ...and drags YouTube's progress bar
    run(250);
    expect(published.at(-1)!.pos).toBeGreaterThan(199);
  });

  it("time reports while a new video loads are not mistaken for scrubbing", () => {
    const { engine, player, clock, published, run } = setup();
    engine.attach(player);
    engine.applyRemote(remote({ at: clock.wall, pos: 40, playing: true }));
    run(3000);
    engine.applyRemote(remote({ at: clock.wall, videoId: VID2, pos: 30, playing: true }));
    // the real player still reports the old video for a moment, then 0, then the new start
    player.t = 43;
    player.st = PS.PLAYING;
    run(250);
    player.t = 0;
    player.st = PS.BUFFERING;
    run(250);
    player.t = 30.5;
    player.st = PS.PLAYING;
    run(3000);
    expect(published).toHaveLength(0);
    expect(Math.abs(player.t - expectedPosition(engine.shared!, clock.wall))).toBeLessThan(TUNING.driftMax);
  });

  it("YouTube's own play button right after a new video is opened is not undone", () => {
    const { engine, player, published, run } = setup();
    engine.attach(player);
    engine.load(VID2, 30); // our "Aç": cued at 30
    run(500);
    player.st = PS.PLAYING; // the user taps the big play button inside the player
    engine.onPlayerState(PS.PLAYING);
    run(3000);
    expect(published.at(-1)!.playing).toBe(true);
    expect(player.st).toBe(PS.PLAYING);
  });

  it("scrubbing on the YouTube controls is broadcast as a seek", () => {
    const { player, published, run } = playingRoom();
    player.t += 90; // user dragged the progress bar
    run(500);
    expect(published).toHaveLength(1);
    expect(published[0].pos).toBeGreaterThan(90);
    expect(published[0].playing).toBe(true);
  });
});

describe("periodic sync check", () => {
  it("corrects drift without broadcasting", () => {
    const { engine, player, clock, published, run } = setup();
    engine.attach(player);
    engine.applyRemote(remote({ at: clock.wall, pos: 0, playing: true }));
    engine.onPlayerState(PS.PLAYING);
    run(3000);
    // the player stalls for 2.5 s (buffering) while the room keeps going
    player.st = PS.BUFFERING;
    run(2500);
    player.st = PS.PLAYING;
    run(1000);
    const expected = expectedPosition(engine.shared!, clock.wall);
    expect(Math.abs(player.t - expected)).toBeLessThan(TUNING.driftMax);
    expect(engine.snapshot().corrections).toBeGreaterThan(0);
    expect(published).toHaveLength(0);
  });
});

describe("blocked autoplay (iOS)", () => {
  it("asks for a tap, then rejoins the timeline after it", () => {
    const { engine, player, clock, published, run } = setup();
    player.blocked = true;
    engine.attach(player);
    engine.applyRemote(remote({ at: clock.wall, pos: 30, playing: true }));
    run(8000);
    expect(engine.snapshot().needsTap).toBe(true);
    // user taps the "join" button
    player.blocked = false;
    engine.unlock();
    engine.onPlayerState(PS.PLAYING);
    expect(engine.snapshot().needsTap).toBe(false);
    run(3000);
    const expected = expectedPosition(engine.shared!, clock.wall);
    expect(Math.abs(player.t - expected)).toBeLessThan(TUNING.driftMax);
    expect(published).toHaveLength(0); // joining is not a room event
  });
});

describe("slow players", () => {
  it("a player that is slow to start is not mistaken for blocked autoplay", () => {
    const { engine, player, clock, run } = setup();
    engine.attach(player);
    engine.applyRemote(remote({ at: clock.wall, pos: 10, playing: false }));
    run(3000);
    player.blocked = true; // play() takes a while to take effect on a real phone
    engine.applyRemote(remote({ at: clock.wall, pos: 10, playing: true }));
    run(1000);
    expect(engine.snapshot().needsTap).toBe(false);
  });
});

describe("local actions", () => {
  it("load cues the new video paused at its start time", () => {
    const { engine, player, published } = setup();
    engine.attach(player);
    engine.load(VID2, 15);
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({ videoId: VID2, playing: false, pos: 15 });
    expect(player.log.at(-1)).toBe(`load:${VID2}@15.0:cue`);
  });

  it("seekBy moves relative to the current position and keeps play state", () => {
    const { engine, player, clock, published, run } = setup();
    engine.attach(player);
    engine.applyRemote(remote({ at: clock.wall, pos: 50, playing: true }));
    engine.onPlayerState(PS.PLAYING);
    run(2000);
    engine.seekBy(-10);
    expect(published.at(-1)!.playing).toBe(true);
    expect(published.at(-1)!.pos).toBeCloseTo(42, 0);
  });

  it("local actions always win over the state they replace", () => {
    const { engine, player, clock, published } = setup();
    engine.attach(player);
    engine.applyRemote(remote({ at: clock.wall + 2000, pos: 0, playing: false })); // partner clock slightly ahead
    engine.play();
    expect(published[0].at).toBeGreaterThan(clock.wall + 2000);
  });
});
