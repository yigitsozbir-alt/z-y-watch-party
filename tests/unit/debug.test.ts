import { describe, expect, it } from "vitest";
import { DebugLog, parseDebugMessage, type DebugMessage } from "../../src/lib/debug/measure";
import { PS, SyncEngine, type PlaybackState, type PlayerAdapter, type TraceEvent } from "../../src/lib/sync/engine";

/** Like YouTube: commands only take effect when the test reports the player's next state. */
class LazyPlayer implements PlayerAdapter {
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
  }
  play() {
    this.log.push("play");
  }
  pause() {
    this.log.push("pause");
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
const EPOCH = 1_700_000_000_000;

/** Phones on one server-synchronised clock; each has its own monotonic clock. */
function world() {
  const clock = { wall: EPOCH };
  const timers: { at: number; fn: () => void }[] = [];
  const players: LazyPlayer[] = [];
  const engines: SyncEngine[] = [];
  let remoteIds = 0;

  const step = (ms: number) => {
    clock.wall += ms;
    for (const p of players) if (p.st === PS.PLAYING) p.t += ms / 1000;
  };
  /** advance time, firing scheduled timers on time (no ticks) */
  const pass = (ms: number) => {
    const end = clock.wall + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers[0];
      if (!next || next.at > end) break;
      timers.shift();
      step(next.at - clock.wall);
      next.fn();
    }
    step(end - clock.wall);
  };
  /** advance time with the 250 ms tick */
  const run = (ms: number) => {
    for (let i = 0; i < ms / 250; i++) {
      pass(250);
      engines.forEach((e) => e.tick());
    }
  };

  const phone = (device: string, slot: string, monoOffset: number, traced = true) => {
    const player = new LazyPlayer();
    const events: TraceEvent[] = [];
    const sent: DebugMessage[] = [];
    const published: PlaybackState[] = [];
    const mono = () => clock.wall - EPOCH + monoOffset;
    let ids = 0;
    let pings = 0;
    const debug = new DebugLog({
      device,
      slot,
      newId: () => `${device}-ping-${++pings}`,
      send: (m) => sent.push(m),
      mono,
      wall: () => clock.wall,
    });
    const engine = new SyncEngine({
      device,
      slot,
      now: () => clock.wall,
      mono,
      newId: () => `${device}-${++ids}`,
      publish: (s) => published.push(s),
      schedule: (fn, ms) => timers.push({ at: clock.wall + ms, fn }),
      trace: traced
        ? (e) => {
            events.push(e);
            debug.onTrace(e);
          }
        : undefined,
    });
    engine.attach(player);
    players.push(player);
    engines.push(engine);
    /** the player reports a new state, as YouTube's onStateChange would */
    const shows = (st: number) => {
      player.st = st;
      engine.onPlayerState(st);
    };
    const forget = () => {
      events.length = 0;
      sent.length = 0;
      player.log.length = 0;
    };
    return { device, engine, player, events, sent, published, debug, mono, shows, forget };
  };

  /** a state made on the other phone ("dev-b") */
  const remote = (p: Partial<PlaybackState>): PlaybackState => ({
    videoId: VID,
    playing: false,
    pos: 0,
    at: clock.wall,
    eventId: `remote-${++remoteIds}`,
    by: "zumra",
    device: "dev-b",
    ...p,
  });

  return { clock, pass, run, phone, remote };
}

type World = ReturnType<typeof world>;
type Phone = ReturnType<World["phone"]>;

/** a room paused at 7 s on a video this player has played before */
function pausedAt7(w: World, ph: Phone, from = w.remote({ pos: 7, playing: false })) {
  ph.engine.applyRemote(from, "db");
  ph.shows(PS.PAUSED);
  w.run(3000);
  ph.forget();
}

function playingFrom0(w: World, ph: Phone) {
  ph.engine.applyRemote(w.remote({ pos: 0, playing: true }));
  ph.shows(PS.PLAYING);
  w.run(3000);
  ph.forget();
}

const of = <T extends TraceEvent["type"]>(ph: Phone, type: T) =>
  ph.events.filter((e): e is Extract<TraceEvent, { type: T }> => e.type === type);

describe("engine trace (?debug=1)", () => {
  it("times a received play: network, engine and player", () => {
    const w = world();
    const a = w.phone("dev-a", "yigit", 10_000);
    pausedAt7(w, a);

    const s = w.remote({ pos: 7, playing: true, at: w.clock.wall - 120 }); // 120 ms on the way
    const t0 = a.mono();
    a.engine.applyRemote(s);
    expect(a.events).toEqual([
      { type: "received", eventId: s.eventId, kind: "play", source: "broadcast", from: "dev-b", at: s.at, recvNow: w.clock.wall, recvMono: t0 },
      // a paused player is first moved to where playback will start (P4), then started
      { type: "command", eventId: s.eventId, cmd: "seek", mono: t0 },
    ]);
    expect(a.player.log).toEqual(["seek:7.27", "play"]);

    w.pass(180);
    a.shows(PS.PLAYING);
    expect(a.events[2]).toEqual({ type: "effect", eventId: s.eventId, state: PS.PLAYING, mono: t0 + 180 });
    expect(a.debug.getSnapshot().rows[0]).toMatchObject({
      dir: "in",
      kind: "play",
      origin: "broadcast",
      net: 120,
      engine: 0,
      player: 180,
      total: null,
    });
    // the sender is told each part as it is measured
    expect(a.sent.filter((m) => m.t === "report")).toEqual([
      { t: "report", to: "dev-b", eventId: s.eventId, net: 120, engine: null, player: null },
      { t: "report", to: "dev-b", eventId: s.eventId, net: 120, engine: 0, player: null },
      { t: "report", to: "dev-b", eventId: s.eventId, net: 120, engine: 0, player: 180 },
    ]);
  });

  it("our own Play button: sent at once, our player timed from there", () => {
    const w = world();
    const a = w.phone("dev-a", "yigit", 10_000);
    pausedAt7(w, a);

    const t0 = a.mono();
    a.engine.play();
    const [sent] = of(a, "sent");
    expect(sent).toMatchObject({ kind: "play", origin: "app", inputMono: t0, sendMono: t0 });
    expect(of(a, "effect")).toEqual([]); // the player has not started yet
    expect(of(a, "command")).toEqual([]); // commands are timed for received states only

    w.pass(90);
    a.shows(PS.PLAYING);
    expect(of(a, "effect")).toEqual([{ type: "effect", eventId: sent.eventId, state: PS.PLAYING, mono: t0 + 90 }]);
    expect(a.debug.getSnapshot().rows[0]).toMatchObject({ dir: "out", origin: "app", inputToSend: 0, ownPlayer: 90, total: null });
  });

  it("a pause on the YouTube controls counts from the moment the player paused (P2 window)", () => {
    const w = world();
    const a = w.phone("dev-a", "yigit", 10_000);
    playingFrom0(w, a);

    const t0 = a.mono();
    a.shows(PS.PAUSED);
    expect(a.events).toEqual([]); // not sent before the pause window
    w.pass(401);
    const sent = of(a, "sent");
    expect(sent).toEqual([
      { type: "sent", eventId: expect.any(String), kind: "pause", origin: "youtube", inputMono: t0, sendMono: t0 + 401 },
    ]);
    expect(of(a, "effect")).toEqual([]); // the player already shows it
    expect(a.debug.getSnapshot().rows[0]).toMatchObject({ dir: "out", kind: "pause", origin: "youtube", inputToSend: 401 });
  });

  it("a play on the YouTube controls counts from the start of buffering (P1)", () => {
    const w = world();
    const a = w.phone("dev-a", "yigit", 10_000);
    pausedAt7(w, a);

    const t0 = a.mono();
    a.shows(PS.BUFFERING);
    w.pass(300);
    a.shows(PS.PLAYING);
    expect(of(a, "sent")).toEqual([
      { type: "sent", eventId: expect.any(String), kind: "play", origin: "youtube", inputMono: t0, sendMono: t0 + 300 },
    ]);
  });

  it("a scrub on the YouTube controls counts from the sample before it (upper bound)", () => {
    const w = world();
    const a = w.phone("dev-a", "yigit", 10_000);
    playingFrom0(w, a);

    const before = a.mono(); // run() ended with a tick: the last sample was taken now
    a.player.t = 200;
    w.run(250);
    expect(of(a, "sent")).toEqual([
      { type: "sent", eventId: expect.any(String), kind: "seek", origin: "youtube", inputMono: before, sendMono: before + 250 },
    ]);
  });

  it("a pause the player already shows (both paused at once) is timed at once, and broadcast only once", () => {
    const w = world();
    const a = w.phone("dev-a", "yigit", 10_000);
    playingFrom0(w, a);

    a.shows(PS.PAUSED); // a pause on YouTube's controls, still in its 400 ms window...
    w.pass(100);
    const t0 = a.mono();
    const s = w.remote({ pos: a.player.t, playing: false }); // ...when the other phone's pause arrives
    a.engine.applyRemote(s);
    expect(a.events).toEqual([
      expect.objectContaining({ type: "received", eventId: s.eventId, kind: "pause" }),
      { type: "effect", eventId: s.eventId, state: PS.PAUSED, mono: t0 },
    ]);
    expect(a.player.log).toEqual([]); // nothing to do: no command, no seek
    expect(a.debug.getSnapshot().rows[0]).toMatchObject({ dir: "in", kind: "pause", engine: null, player: 0 });
    w.pass(400);
    expect(of(a, "sent")).toEqual([]); // the room's pause won: ours is not broadcast too
    expect(a.published).toEqual([]);
  });

  it("a copy from the database has no network time and is not reported back", () => {
    const w = world();
    const a = w.phone("dev-a", "yigit", 10_000);
    const s = w.remote({ pos: 30, playing: false, at: w.clock.wall - 90_000 }); // made 90 s ago
    a.engine.applyRemote(s, "db");
    expect(of(a, "received")[0]).toMatchObject({ kind: "video", source: "db" });
    expect(of(a, "command")[0]).toMatchObject({ cmd: "load" });
    w.pass(400);
    a.shows(PS.CUED);
    expect(a.debug.getSnapshot().rows[0]).toMatchObject({ dir: "in", origin: "db", net: null, engine: 0, player: 400 });
    expect(a.sent).toEqual([]);
  });

  it("tracing changes nothing the player is told or the room is sent", () => {
    const script = (traced: boolean) => {
      const w = world();
      const a = w.phone("dev-a", "yigit", 10_000, traced);
      a.engine.applyRemote(w.remote({ pos: 0, playing: true }));
      a.shows(PS.PLAYING);
      w.run(3000);
      a.shows(PS.PAUSED); // YouTube controls
      w.pass(401);
      w.run(1000);
      a.engine.play(); // our button
      w.pass(80);
      a.shows(PS.PLAYING);
      w.run(1000);
      a.engine.applyRemote(w.remote({ pos: 120, playing: true }));
      a.shows(PS.BUFFERING);
      w.pass(200);
      a.shows(PS.PLAYING);
      w.run(2000);
      a.player.t = 300; // scrub
      w.run(500);
      a.engine.applyRemote(w.remote({ pos: 310, playing: false }));
      a.shows(PS.PAUSED);
      w.run(1000);
      a.engine.seekTo(42);
      w.run(1000);
      return { log: a.player.log, published: a.published, events: a.events.length };
    };
    const traced = script(true);
    const plain = script(false);
    expect(traced.events).toBeGreaterThan(10);
    expect(plain.events).toBe(0);
    expect(traced.log).toEqual(plain.log);
    expect(traced.published).toEqual(plain.published);
    expect(traced.published.length).toBeGreaterThanOrEqual(4);
  });
});

describe("DebugLog", () => {
  function log(device = "dev-a") {
    const t = { mono: 1000, wall: EPOCH };
    const sent: DebugMessage[] = [];
    let n = 0;
    const d = new DebugLog({
      device,
      slot: "yigit",
      newId: () => `p${++n}`,
      send: (m) => sent.push(m),
      mono: () => t.mono,
      wall: () => t.wall,
    });
    return { d, t, sent };
  }

  it("adds the other phone's report to our row and totals the chain", () => {
    const { d } = log();
    d.onTrace({ type: "sent", eventId: "e1", kind: "pause", origin: "youtube", inputMono: 600, sendMono: 1001 });
    d.onMessage({ t: "report", to: "dev-a", eventId: "e1", net: 95.4, engine: 0.6, player: null });
    expect(d.getSnapshot().rows[0]).toMatchObject({ inputToSend: 401, net: 95.4, engine: 0.6, player: null, total: null });
    d.onMessage({ t: "report", to: "dev-a", eventId: "e1", net: 95.4, engine: 0.6, player: 160 });
    expect(d.getSnapshot().rows[0]).toMatchObject({ inputToSend: 401, net: 95.4, engine: 0.6, player: 160, total: 657 });
  });

  it("ignores reports for another phone, unknown events, incoming rows and malformed ones", () => {
    const { d } = log();
    d.onTrace({ type: "sent", eventId: "e1", kind: "play", origin: "app", inputMono: 1000, sendMono: 1000 });
    d.onTrace({ type: "received", eventId: "e2", kind: "play", source: "broadcast", from: "dev-b", at: 5000, recvNow: 5100, recvMono: 2000 });
    const before = d.getSnapshot();
    d.onMessage({ t: "report", to: "dev-c", eventId: "e1", net: 1, engine: 1, player: 1 });
    d.onMessage({ t: "report", to: "dev-a", eventId: "nope", net: 1, engine: 1, player: 1 });
    d.onMessage({ t: "report", to: "dev-a", eventId: "e2", net: 1, engine: 1, player: 1 });
    d.onMessage({ t: "report", to: "dev-a", eventId: "e1", net: "1", engine: 1, player: 1 });
    d.onMessage("report");
    expect(d.getSnapshot()).toBe(before);
    expect(before.rows.map((r) => [r.eventId, r.net, r.total])).toEqual([
      ["e2", 100, null],
      ["e1", null, null],
    ]);
  });

  it("measures the round trip to the other phone", () => {
    const { d, t, sent } = log();
    d.ping();
    expect(sent).toEqual([{ t: "ping", id: "p1", from: "dev-a" }]);
    expect(d.getSnapshot().partnerDebug).toBe(false);
    t.mono += 80;
    d.onMessage({ t: "pong", id: "p1", to: "dev-a" });
    d.ping();
    t.mono += 120;
    d.onMessage({ t: "pong", id: "p2", to: "dev-a" });
    d.ping();
    t.mono += 100;
    d.onMessage({ t: "pong", id: "p3", to: "dev-a" });
    expect(d.getSnapshot().rtt).toEqual({ last: 100, median: 100, samples: 3 });
    expect(d.getSnapshot().partnerDebug).toBe(true);

    // a duplicate, an unknown id or another phone's pong adds nothing
    d.onMessage({ t: "pong", id: "p3", to: "dev-a" });
    d.onMessage({ t: "pong", id: "p9", to: "dev-a" });
    d.ping();
    d.onMessage({ t: "pong", id: "p4", to: "dev-c" });
    expect(d.getSnapshot().rtt.samples).toBe(3);

    // no answer for a while: the other phone is shown as not measuring
    t.mono += 6001;
    d.ping();
    expect(d.getSnapshot().partnerDebug).toBe(false);
  });

  it("keeps the last 20 round trips; the median of an even count is the middle pair's mean", () => {
    const { d, t } = log();
    for (let i = 1; i <= 25; i++) {
      d.ping();
      t.mono += i * 10;
      d.onMessage({ t: "pong", id: `p${i}`, to: "dev-a" });
    }
    // samples 60..250 ms remain: the median of 20 is (150 + 160) / 2
    expect(d.getSnapshot().rtt).toEqual({ last: 250, median: 155, samples: 20 });
  });

  it("answers the other phone's ping, not its own", () => {
    const { d, sent } = log();
    d.onMessage({ t: "ping", id: "q1", from: "dev-b" });
    d.onMessage({ t: "ping", id: "q2", from: "dev-a" });
    expect(sent).toEqual([{ t: "pong", id: "q1", to: "dev-b" }]);
  });

  it("reports each measured part of a live change back to its sender", () => {
    const { d, sent } = log();
    d.onTrace({ type: "received", eventId: "e2", kind: "pause", source: "broadcast", from: "dev-b", at: 5000, recvNow: 5090.26, recvMono: 2000 });
    d.onTrace({ type: "command", eventId: "e2", cmd: "pause", mono: 2000.4 });
    d.onTrace({ type: "effect", eventId: "e2", state: PS.PAUSED, mono: 2150 });
    expect(sent).toEqual([
      { t: "report", to: "dev-b", eventId: "e2", net: 90.3, engine: null, player: null },
      { t: "report", to: "dev-b", eventId: "e2", net: 90.3, engine: 0.4, player: null },
      { t: "report", to: "dev-b", eventId: "e2", net: 90.3, engine: 0.4, player: 149.6 },
    ]);
  });

  it("validates debug messages: ids, finite bounded times, no extra fields", () => {
    const long = "x".repeat(65);
    expect(parseDebugMessage({ t: "ping", id: "a", from: "b", extra: "<b>" })).toEqual({ t: "ping", id: "a", from: "b" });
    expect(parseDebugMessage({ t: "report", to: "a", eventId: "e", net: null, engine: 0, player: 12.5 })).toEqual({
      t: "report",
      to: "a",
      eventId: "e",
      net: null,
      engine: 0,
      player: 12.5,
    });
    const report = { t: "report", to: "a", eventId: "e", net: 1, engine: 0, player: 0 };
    for (const bad of [
      null,
      "ping",
      42,
      {},
      { t: "hack", id: "a" },
      { t: "ping", id: long, from: "b" },
      { t: "ping", id: "", from: "b" },
      { t: "ping", id: 7, from: "b" },
      { t: "pong", id: "a" },
      { ...report, to: long },
      { ...report, net: Number.NaN },
      { ...report, net: Number.POSITIVE_INFINITY },
      { ...report, engine: 600_001 },
      { ...report, player: -600_001 },
      { ...report, net: "90" },
      { ...report, player: undefined },
    ]) {
      expect(parseDebugMessage(bad)).toBeNull();
    }
  });

  it("shows the newest 20 rows, copies 50, and keeps device ids and clock readings out", () => {
    const { d } = log();
    for (let i = 1; i <= 59; i++) d.onTrace({ type: "sent", eventId: `e${i}`, kind: "seek", origin: "app", inputMono: i, sendMono: i });
    d.onTrace({ type: "received", eventId: "e60", kind: "play", source: "broadcast", from: "dev-b", at: 5000, recvNow: 5100, recvMono: 2000 });
    const snap = d.getSnapshot();
    expect(snap.rows).toHaveLength(20);
    expect(snap.rows[0].eventId).toBe("e60");
    expect(snap.rows[19].eventId).toBe("e41");
    const json = d.toJSON();
    expect(json).toMatchObject({ app: "zy-debug", version: 1, slot: "yigit", createdAt: new Date(EPOCH).toISOString() });
    expect(json.rows).toHaveLength(50);
    expect(json.rows[0].eventId).toBe("e11");
    const text = JSON.stringify(json);
    expect(text).not.toMatch(/dev-a|dev-b|Mono|"from"/);
  });

  it("works as a React external store: same snapshot until something changes", () => {
    const { d } = log();
    let calls = 0;
    const off = d.subscribe(() => calls++);
    const s1 = d.getSnapshot();
    expect(d.getSnapshot()).toBe(s1);
    d.onTrace({ type: "sent", eventId: "e1", kind: "play", origin: "app", inputMono: 1, sendMono: 1 });
    expect(calls).toBe(1);
    expect(d.getSnapshot()).not.toBe(s1);
    d.clear();
    expect(calls).toBe(2);
    expect(d.getSnapshot().rows).toEqual([]);
    off();
    d.onTrace({ type: "sent", eventId: "e2", kind: "play", origin: "app", inputMono: 1, sendMono: 1 });
    expect(calls).toBe(2);
  });
});

describe("two phones (?debug=1 on both)", () => {
  it("the receiving phone's parts come back and complete the sender's row", () => {
    const w = world();
    const a = w.phone("dev-a", "yigit", 10_000);
    const b = w.phone("dev-b", "zumra", 55_555); // unrelated monotonic clocks
    const start = w.remote({ pos: 7, playing: false, device: "dev-x" });
    pausedAt7(w, a, start);
    pausedAt7(w, b, start);

    // round trip: 70 ms each way
    a.debug.ping();
    w.pass(70);
    a.sent.splice(0).forEach((m) => b.debug.onMessage(m));
    w.pass(70);
    b.sent.splice(0).forEach((m) => a.debug.onMessage(m));
    expect(a.debug.getSnapshot().rtt.last).toBe(140);

    // Yiğit taps Play
    a.engine.play();
    const s = a.published.at(-1)!;
    w.pass(60);
    a.shows(PS.PLAYING);
    w.pass(40); // 100 ms after sending, the broadcast reaches Zümra
    b.engine.applyRemote(s);
    w.pass(150);
    b.shows(PS.PLAYING);
    b.sent.splice(0).forEach((m) => a.debug.onMessage(m));

    const row = a.debug.getSnapshot().rows.find((r) => r.eventId === s.eventId);
    expect(row).toMatchObject({
      dir: "out",
      kind: "play",
      origin: "app",
      inputToSend: 0,
      ownPlayer: 60,
      net: 100,
      engine: 0,
      player: 150,
      total: 250,
    });
    expect(b.debug.getSnapshot().rows[0]).toMatchObject({ dir: "in", eventId: s.eventId, net: 100, engine: 0, player: 150 });
  });
});
